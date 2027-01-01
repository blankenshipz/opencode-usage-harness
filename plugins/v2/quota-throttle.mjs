// r20 item 4: timer-based quota sampling and a real dispatch throttle when pace is ahead.
//
// Sampling: every QUOTA_SAMPLE_MS the provider quota snapshot is read and fed to
// quotaPace, so the trailing weekly burn samples (burn-pacing.mjs) accrue even
// when nothing is dispatching. Read-only; failures are ignored.
//
// Throttle: while the selected provider's pace is "ahead", a NEW child (not a
// continuation of an existing one) is admitted only while fewer than
// THROTTLE_MAX_ACTIVE harness children of the same root are active. Continuations,
// compaction and required independent reviews are never throttled.
//
// Budget brake (r25): projects the weekly used percent at reset from the observed trailing burn
// (burn-pacing windowBurn). Projected > 100%: level 1 caps builder children to 1 active per root;
// level 2 (used >= 90%, or projected > 115% with at least MIN_USED_FOR_PROJECTED_HOLD used) refuses
// new builder children unless user-requested (0.4.19: verified by the caller, never the router's own
// claim). dec10 (a3 H3): at level >= 1, new senior-builder and
// builder children are also demoted one tier within the provider (throttleDemotion).
// Required reviews, verifier/reviewer agents, continuations and compaction are never braked.
// Missing data fails open (0.4.7: a missing burn rate does not; see weeklyStatus). HARNESS_BUDGET_BRAKE=off disables it.
import { quotaPace, modelReference, routeUnavailableReason } from './dispatch-routing.mjs';
import { canonicalHarnessRole, harnessRoleIDs } from './agent-mode.mjs';
import { enableBurnPersistence, windowBurn } from './burn-pacing.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { statePath } from './paths.mjs';
import { appendTelemetrySync } from './telemetry-append.mjs';

export const QUOTA_SAMPLE_MS = 10 * 60_000;
export const THROTTLE_MAX_ACTIVE = 2;

function activeChildren({ rootID, records, sessions, callerID }) {
  const byID = new Map((sessions ?? []).map(s => [s.id, s]));
  const ancestors = new Set();
  for (let s = byID.get(callerID), guard = 0; s && guard < 64; s = byID.get(s.parentID), guard++) ancestors.add(s.id);
  return (records ?? []).filter(r => r?.rootID === rootID && !(r.childID && ancestors.has(r.childID)) &&
    !(r.parked && r.parked.generation === r.admissionGeneration) &&
    ((r.childID && byID.get(r.childID)?.active) || (r.inFlight && ['starting', 'running'].includes(r.state ?? 'starting')))).map(r => r.childID ?? r.key);
}

const msOf = v => typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : Date.parse(v);

// 0.4.7 (M6): a rate is always available while used_percent is known. Before 12 h of the window
// elapsed (right after a weekly reset, or after a restart wiped the in-memory burn samples) the
// week-to-date average is taken over max(elapsed, 12 h). That is a lower bound on the real rate, so
// a projection above 100% is certainly ahead, and it equals the 12 h average at the boundary.
export const FRESH_WINDOW_FLOOR_H = 12;
const WEEK_MINUTES = 10080;

// Weekly account windows for the provider. A window whose reset already passed (a snapshot read
// before the reset) is rolled forward: a fresh window that started at the old reset, used 0,
// marked stale with reason window_expired.
function weeklyWindows(quota, provider, now) {
  const pool = quota?.pools ? quota.pools[provider] : undefined;
  const out = [];
  for (const w of pool?.windows ?? []) {
    if ((w.scope ?? 'account') !== 'account' || !Number.isFinite(w.used_percent) || !Number.isFinite(w.duration_minutes) || w.duration_minutes < WEEK_MINUTES) continue;
    const reset = msOf(w.resets_at);
    if (!Number.isFinite(reset)) continue;
    if (reset > now) { out.push({ w, resetMs: reset, used: w.used_percent }); continue; }
    const span = w.duration_minutes * 60_000, next = reset + Math.ceil((now - reset + 1) / span) * span;
    out.push({ w, resetMs: next, used: 0, stale: true, reason: 'window_expired', windowStartedAt: new Date(next - span).toISOString() });
  }
  return out;
}

// Worst weekly status for the provider: { used, resetsAt, projected, rate, rateSource, stale?, reason? },
// or undefined when no weekly account window with a used percent exists.
export function weeklyStatus(quota, provider = 'openai', now = Date.now(), burn = windowBurn) {
  let worst;
  for (const { w, resetMs, used, stale, reason, windowStartedAt } of weeklyWindows(quota, provider, now)) {
    let rate, rateSource;
    if (stale) { rate = 0; rateSource = 'fresh_window'; }
    else {
      // r26 fable: a short trailing burst must not be extrapolated over the whole week.
      // Prefer the week-to-date average (used / elapsed) once 12 h of the window elapsed.
      const elapsedH = Math.max(0, (w.duration_minutes * 60_000 - (resetMs - now)) / 3600_000);
      if (Number.isFinite(w.burn_rate_per_hour)) { rate = w.burn_rate_per_hour; rateSource = 'provider'; }
      else if (elapsedH >= FRESH_WINDOW_FLOOR_H) { rate = used / elapsedH; rateSource = 'week_average'; }
      else {
        const trailing = burn(provider, w, now)?.ratePerHour;
        if (Number.isFinite(trailing)) { rate = trailing; rateSource = 'trailing_burn'; }
        else { rate = used / FRESH_WINDOW_FLOOR_H; rateSource = 'fresh_window_floor'; }
      }
    }
    const projected = Number.isFinite(rate) ? used + rate * (resetMs - now) / 3600_000 : undefined;
    const status = { used, resetsAt: new Date(resetMs).toISOString(), projected, rate, rateSource, ...(stale ? { stale, reason, windowStartedAt } : {}) };
    const score = s => Number.isFinite(s.projected) ? s.projected : s.used;
    if (!worst || score(status) > score(worst)) worst = status;
  }
  return worst;
}

// Worst weekly projection for the provider, or undefined when data is missing.
export function weeklyProjection(quota, provider = 'openai', now = Date.now(), burn = windowBurn) {
  const s = weeklyStatus(quota, provider, now, burn);
  return s && Number.isFinite(s.projected) ? { projected: s.projected, used: s.used, resetsAt: s.resetsAt } : undefined;
}

// Level from a status (dec10, a3 M2/M3):
//   2 at used >= 90% (with or without a projection: the brake never opens near the cap),
//   2 at projected > 115% only once used >= MIN_USED_FOR_PROJECTED_HOLD (early in a week the
//     12 h floor projects a few busy hours to several hundred percent; that is level 1, not a hold),
//   1 at projected > 100%.
export const MIN_USED_FOR_PROJECTED_HOLD = 35;
export const HOLD_USED_PERCENT = 90;
export const levelOf = s => {
  if (!s || !Number.isFinite(s.used)) return 0;
  if (s.used >= HOLD_USED_PERCENT) return 2;
  if (!Number.isFinite(s.projected)) return 0;
  if (s.projected > 115 && s.used >= MIN_USED_FOR_PROJECTED_HOLD) return 2;
  return s.projected > 100 ? 1 : 0;
};

export function budgetBrake({ quota, provider = 'openai', now = Date.now(), agent, newChild, compact = false, review = false, userRequested = false,
  rootID, records, sessions, callerID, env = process.env, burn, refusal } = {}) {
  if (String(env?.HARNESS_BUDGET_BRAKE ?? '').toLowerCase() === 'off') return undefined;
  // Builders only: reviews, verifiers, routers and other roles are never braked.
  if (!newChild || compact || review || /verif|review/i.test(String(agent ?? '')) || !/build|debug|implement/i.test(String(agent ?? ''))) return undefined;
  let p;
  try { p = weeklyStatus(quota, provider, now, burn ?? windowBurn); } catch { /* as unknown */ }
  // 0.4.19: without a reading (no routing metadata, failed read) a recent refusal still counts.
  const remembered = !p && refusal?.provider === provider;
  if (remembered) p = refusal;
  const level = levelOf(p);
  if (!level) return undefined;
  const fact = { reason: 'weekly_budget_brake', level, provider, used: p.used, projected: p.projected, resetsAt: p.resetsAt, ...(remembered ? { remembered } : {}) };
  const projection = Number.isFinite(p.projected) ? `projected ${Math.round(p.projected)}% of the weekly allowance` : 'no burn rate yet; weekly allowance nearly used';
  const head = `task-dispatch: QUOTA_BUDGET_BRAKE: pacing for weekly quota (level ${level}): ${projection} at reset ${p.resetsAt} (used ${Math.round(p.used)}% now).`;
  const tail = 'No child was launched; this is pacing, not a permission denial.';
  if (userRequested) return undefined;
  if (level === 2)
    return { ...fact,
      message: `${head} New builder children are paused until the projection drops or the quota resets; continue an existing child or run reviews/verification instead. ${tail}` };
  const active = activeChildren({ rootID, records, sessions, callerID });
  if (active.length < 1) return undefined;
  return { ...fact, active, maxActive: 1,
    message: `${head} Limit is 1 active builder child per root; ${active.length} active. Wait for it to finish or continue it. ${tail}` };
}

// 0.4.19: brake refusals are kept in the ownership state (brakeRefusals), one per root and provider,
// so a refused router cannot reissue the work in a form the brake has no reading for. A refusal made
// from a remembered one does not extend it.
export const BRAKE_REFUSAL_MS = 10 * 60_000;
const MAX_REFUSALS = 50;
const refusalActive = (r, now) => Number.isFinite(r?.at) && now >= r.at && now - r.at < BRAKE_REFUSAL_MS && !(msOf(r.resetsAt) <= now);
export function activeRefusal(state, { rootID, provider = 'openai', now = Date.now() } = {}) {
  const found = (Array.isArray(state?.brakeRefusals) ? state.brakeRefusals : []).find(r => r?.rootID === rootID && r.provider === provider);
  return refusalActive(found, now) ? found : undefined;
}
export function recordRefusal(state, throttled, { rootID, taskId, workKey, now = Date.now() } = {}) {
  if (throttled?.reason !== 'weekly_budget_brake' || throttled.remembered) return false;
  const { provider, level, used, projected, resetsAt } = throttled;
  state.brakeRefusals = [...(Array.isArray(state.brakeRefusals) ? state.brakeRefusals : []).filter(r => refusalActive(r, now) && !(r.rootID === rootID && r.provider === provider)),
    { rootID, provider, taskId, workKey, level, used, projected, resetsAt, at: now }].slice(-MAX_REFUSALS);
  return true;
}

// Counts same-root children that are active natively or still being admitted (inFlight, possibly
// without a childID yet). Excludes the caller and its own ancestors, and parked children.
// Optional quota/agent/userRequested/provider enable the weekly budget brake (fails open without them).
// userRequested must come from the user's own message (task-dispatch checks it), not from routing.priority.
// refusal: an activeRefusal() of this root and provider.
export function dispatchThrottle({ pace, newChild, compact = false, review = false, rootID, records, sessions, callerID, maxActive = THROTTLE_MAX_ACTIVE,
  quota, provider, agent, userRequested, now, env, burn, refusal }) {
  if (quota) {
    const brake = budgetBrake({ quota, provider, agent, newChild, compact, review, userRequested: userRequested === true,
      rootID, records, sessions, callerID, now, env, burn, refusal });
    if (brake) return brake;
  }
  if (pace !== 'ahead' || !newChild || compact || review) return undefined;
  const active = activeChildren({ rootID, records, sessions, callerID });
  if (active.length < maxActive) return undefined;
  return { reason: 'quota_pace_ahead', active, maxActive,
    message: `task-dispatch: QUOTA_PACE_THROTTLED: provider quota pace is ahead of the sustainable rate; ${active.length} children of this root are active (limit ${maxActive} while ahead). No child was launched. Wait for an active child to finish (or continue an existing child) before starting new work; this is pacing, not a permission denial.` };
}

// parity 4.11: brake level for a provider: 0 none, 1 projected > 100%, 2 used >= 90% or (projected > 115% and used >= 35%).
// 0.4.7 (M6): used/resetsAt are reported whenever the weekly window is known, projected only with a rate.
export function brakeLevel(quota, provider = 'openai', now = Date.now(), burn = windowBurn) {
  let p;
  try { p = weeklyStatus(quota, provider, now, burn); } catch { return { level: 0, reason: 'read_failed' }; }
  if (!p) return { level: 0, reason: 'no_window' };
  // no_rate is a safeguard only: since 0.4.7 weeklyStatus always produces a finite rate.
  return { level: levelOf(p), projected: p.projected, used: p.used, resetsAt: p.resetsAt, rateSource: p.rateSource,
    ...(p.stale ? { stale: true } : {}), ...(p.reason ? { reason: p.reason } : !Number.isFinite(p.projected) ? { reason: 'no_rate' } : {}) };
}
// Shared gate (bin/subscription-quota.mjs --gate): ok | slow | hold.
export const gateWord = level => level >= 2 ? 'hold' : level === 1 ? 'slow' : 'ok';
export function gateLevel(quota, provider = 'anthropic', now = Date.now(), burn = windowBurn) {
  return gateWord(brakeLevel(quota, provider, now, burn).level);
}
// dec10 (a3 H3): at brake level >= 1 a NEW builder-family child is routed one tier down within its
// provider: senior-builder -> the builder role's model, builder -> the quick-builder role's model,
// builder-high -> builder. Never applied to continuations (running or warm sessions keep their
// model), explicit models or overrides, required independent reviews, compaction or user-priority
// work. builder -> quick-builder is skipped for risk high or complexity complex. Only applies when
// the lower tier is configured on the same provider with a different model reference and passes the
// availability checks selectDispatchModel applies (0.4.13: strict task fit, scoped quota).
// HARNESS_BUDGET_BRAKE=off or HARNESS_THROTTLE_DEMOTION=off disables it.
export const DEMOTION_TIERS = Object.freeze({ 'senior-builder': 'builder', 'builder-high': 'builder', builder: 'quick-builder' });
export function throttleDemotion({ input, routing, agents, quota, requested, userRequested = false, now = Date.now(), env = process.env, burn } = {}) {
  if (['off'].includes(String(env?.HARNESS_BUDGET_BRAKE ?? '').toLowerCase()) || String(env?.HARNESS_THROTTLE_DEMOTION ?? '').toLowerCase() === 'off') return undefined;
  if (requested || input?.compact || input?.model !== undefined || routing?.modelOverride || input?.routing?.reviewIndependence === 'required'
    || userRequested === true || !routing?.selected) return undefined;
  const role = canonicalHarnessRole(input?.agent ?? input?.subagent_type);
  const tierRole = DEMOTION_TIERS[role];
  if (!tierRole) return undefined;
  if (tierRole === 'quick-builder' && (input?.routing?.risk === 'high' || input?.routing?.complexity === 'complex')) return undefined;
  const provider = String(routing.selected).split('/')[0];
  const brake = brakeLevel(quota, provider, now, burn ?? windowBurn);
  if (!(brake.level >= 1)) return undefined;
  const target = modelReference((agents ?? []).find(a => harnessRoleIDs(tierRole).includes(a?.id ?? a?.name))?.model);
  if (!target || target.split('/')[0] !== provider || target === routing.selected) return undefined;
  // 0.4.13 (M3): the lower tier must pass the availability checks selectDispatchModel applies; its
  // scoped quota is checked with or without routing policy v1.
  if (routeUnavailableReason(target, { input, quota, enforceScopedQuota: true })) return undefined;
  return { from: routing.selected, to: target, role, tierRole, level: brake.level, projected: brake.projected, used: brake.used, reason: `weekly_brake_level_${brake.level}` };
}

// dec10 (a3 M1, b1 M4): every real brake/throttle refusal and demotion is one row in
// quota-throttle.jsonl, distinct from the timer's hypothetical `decision` rows.
export const THROTTLE_CODES = Object.freeze({ weekly_budget_brake: 'QUOTA_BUDGET_BRAKE', quota_pace_ahead: 'QUOTA_PACE_THROTTLED' });
export const throttleCode = reason => THROTTLE_CODES[reason] ?? 'QUOTA_PACE_THROTTLED';
export function logThrottleEvent(record, { file = statePath('telemetry', 'quota-throttle.jsonl'), now = Date.now(), io = fs } = {}) {
  try { appendTelemetrySync(file, { at: new Date(now).toISOString(), ...record }, { io }); } catch { /* telemetry is best effort */ }
}
export function throttleDenialRecord(throttled, { agent, rootID, taskId, provider, unverifiedPriority = false } = {}) {
  return { event: 'denied', reason: throttled.reason, code: throttleCode(throttled.reason), level: Number.isInteger(throttled.level) ? throttled.level : null,
    agent: agent ?? null, rootID: rootID ?? null, taskId: taskId ?? null, provider: provider ?? null,
    ...(unverifiedPriority ? { unverifiedPriority: true } : {}), ...(throttled.remembered ? { remembered: true } : {}),
    ...(Number.isFinite(throttled.projected) ? { projected: Math.round(throttled.projected * 10) / 10 } : {}),
    ...(Array.isArray(throttled.active) ? { active: throttled.active.length } : {}), ...(Number.isInteger(throttled.maxActive) ? { maxActive: throttled.maxActive } : {}) };
}

// 0.4.7 (M6): every plugin instance runs a sampler, so one minute held 2 to 6 rows. One process-wide
// registry keyed by file, provider and minute keeps one row each. A shape change needs a new key.
const MAX_SAMPLE_KEYS = 4096;
const sampleLogged = globalThis[Symbol.for('opencode-usage-harness.quota-sample.v1')] ??= { keys: new Set(), order: [] };
export function logQuotaSample(paces, quota, { now = Date.now(), file = statePath('telemetry', 'quota-throttle.jsonl'), fsImpl = fs, burn = windowBurn, reason } = {}) {
  try {
    const providers = Object.keys(paces ?? {});
    const minute = new Date(now).toISOString().slice(0, 16);
    const rows = [];
    for (const provider of providers) {
      const key = [path.resolve(file), provider, minute].join('\0');
      if (sampleLogged.keys.has(key)) continue;
      sampleLogged.keys.add(key); sampleLogged.order.push(key);
      if (sampleLogged.order.length > MAX_SAMPLE_KEYS) sampleLogged.keys.delete(sampleLogged.order.shift());
      const b = reason ? { level: 0, reason } : brakeLevel(quota, provider, now, burn);
      const decision = b.level >= 2 ? 'hold_new_builders' : b.level === 1 ? 'cap_one_builder' : paces[provider] === 'ahead' ? 'throttle_new_children' : 'admit';
      rows.push(JSON.stringify({ at: new Date(now).toISOString(), provider, pace: paces[provider], projected: Number.isFinite(b.projected) ? Math.round(b.projected * 10) / 10 : null,
        used: b.used ?? null, resetsAt: b.resetsAt ?? null, level: b.level, decision, ...(b.rateSource ? { rateSource: b.rateSource } : {}),
        ...(b.stale ? { stale: true } : {}), ...(b.reason ? { reason: b.reason } : {}) }));
    }
    if (!rows.length) return;
    appendTelemetrySync(file, rows.join('\n') + '\n', { io: fsImpl }); // dec10: 0600, size-capped
  } catch { /* telemetry is best effort */ }
}

export function sampleQuota(quota, now = Date.now()) {
  const providers = Object.keys(quota?.pools ?? {});
  return Object.fromEntries((providers.length ? providers : ['openai']).map(provider => [provider, quotaPace(quota, now, provider)]));
}

export function installQuotaSampler(ctx, { read, intervalMs = QUOTA_SAMPLE_MS, setTimer = setInterval, clearTimer = clearInterval, now = Date.now, onSample = () => {}, log = logQuotaSample } = {}) {
  if (typeof read !== 'function') return { stop() {}, sample: async () => undefined };
  enableBurnPersistence();
  let busy = false, providers = ['openai'];
  const sample = async () => {
    if (busy) return undefined;
    busy = true;
    try { const quota = await read(ctx), at = now(); const paces = sampleQuota(quota, at); providers = Object.keys(paces); log(paces, quota, { now: at }); onSample(paces); return paces; }
    // 0.4.7 (M6): a failed read is a row with reason read_failed, not a silent gap.
    catch { try { log(Object.fromEntries(providers.map(p => [p, 'unknown'])), undefined, { now: now(), reason: 'read_failed' }); } catch { /* best effort */ } return undefined; }
    finally { busy = false; }
  };
  const timer = setTimer(() => { void sample(); }, intervalMs);
  timer?.unref?.();
  return { stop() { clearTimer(timer); }, sample };
}
