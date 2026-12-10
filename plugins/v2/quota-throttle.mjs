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
// level 2 (projected > 115% or used >= 90%) refuses new builder children unless user-requested.
// Required reviews, verifier/reviewer agents, continuations and compaction are never braked.
// Missing data fails open (0.4.7: a missing burn rate does not; see weeklyStatus). HARNESS_BUDGET_BRAKE=off disables it.
import { quotaPace } from './dispatch-routing.mjs';
import { windowBurn } from './burn-pacing.mjs';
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

// Level from a status: 2 at projected > 115% or (projected > 100% and used >= 90%), 1 at projected > 100%.
// Without a projection, used >= 90% alone is level 2: the brake never opens just because a rate is missing.
const levelOf = s => !s ? 0 : Number.isFinite(s.projected)
  ? (s.projected > 100 ? (s.projected > 115 || s.used >= 90 ? 2 : 1) : 0)
  : (s.used >= 90 ? 2 : 0);

export function budgetBrake({ quota, provider = 'openai', now = Date.now(), agent, newChild, compact = false, review = false, userRequested = false,
  rootID, records, sessions, callerID, env = process.env, burn } = {}) {
  if (String(env?.HARNESS_BUDGET_BRAKE ?? '').toLowerCase() === 'off') return undefined;
  // Builders only: reviews, verifiers, routers and other roles are never braked.
  if (!newChild || compact || review || /verif|review/i.test(String(agent ?? '')) || !/build|debug|implement/i.test(String(agent ?? ''))) return undefined;
  let p;
  try { p = weeklyStatus(quota, provider, now, burn ?? windowBurn); } catch { return undefined; }
  const level = levelOf(p);
  if (!level) return undefined;
  const projection = Number.isFinite(p.projected) ? `projected ${Math.round(p.projected)}% of the weekly allowance` : 'no burn rate yet; weekly allowance nearly used';
  const head = `task-dispatch: QUOTA_BUDGET_BRAKE: pacing for weekly quota (level ${level}): ${projection} at reset ${p.resetsAt} (used ${Math.round(p.used)}% now).`;
  const tail = 'No child was launched; this is pacing, not a permission denial.';
  if (userRequested) return undefined;
  if (level === 2)
    return { reason: 'weekly_budget_brake', level, projected: p.projected, resetsAt: p.resetsAt,
      message: `${head} New builder children are paused until the projection drops or the quota resets; continue an existing child or run reviews/verification instead. ${tail}` };
  const active = activeChildren({ rootID, records, sessions, callerID });
  if (active.length < 1) return undefined;
  return { reason: 'weekly_budget_brake', level, projected: p.projected, resetsAt: p.resetsAt, active, maxActive: 1,
    message: `${head} Limit is 1 active builder child per root; ${active.length} active. Wait for it to finish or continue it. ${tail}` };
}

// Counts same-root children that are active natively or still being admitted (inFlight, possibly
// without a childID yet). Excludes the caller and its own ancestors, and parked children.
// Optional quota/agent/userRequested/priority/provider enable the weekly budget brake (fails open without them).
export function dispatchThrottle({ pace, newChild, compact = false, review = false, rootID, records, sessions, callerID, maxActive = THROTTLE_MAX_ACTIVE,
  quota, provider, agent, userRequested, priority, now, env, burn }) {
  if (quota) {
    const brake = budgetBrake({ quota, provider, agent, newChild, compact, review, userRequested: userRequested === true || priority === 'user',
      rootID, records, sessions, callerID, now, env, burn });
    if (brake) return brake;
  }
  if (pace !== 'ahead' || !newChild || compact || review) return undefined;
  const active = activeChildren({ rootID, records, sessions, callerID });
  if (active.length < maxActive) return undefined;
  return { reason: 'quota_pace_ahead', active, maxActive,
    message: `task-dispatch: QUOTA_PACE_THROTTLED: provider quota pace is ahead of the sustainable rate; ${active.length} children of this root are active (limit ${maxActive} while ahead). No child was launched. Wait for an active child to finish (or continue an existing child) before starting new work; this is pacing, not a permission denial.` };
}

// parity 4.11: brake level for a provider: 0 none, 1 projected > 100%, 2 projected > 115% or used >= 90%.
// 0.4.7 (M6): used/resetsAt are reported whenever the weekly window is known, projected only with a rate.
export function brakeLevel(quota, provider = 'openai', now = Date.now(), burn = windowBurn) {
  let p;
  try { p = weeklyStatus(quota, provider, now, burn); } catch { return { level: 0, reason: 'read_failed' }; }
  if (!p) return { level: 0, reason: 'no_window' };
  return { level: levelOf(p), projected: p.projected, used: p.used, resetsAt: p.resetsAt, rateSource: p.rateSource,
    ...(p.stale ? { stale: true } : {}), ...(p.reason ? { reason: p.reason } : !Number.isFinite(p.projected) ? { reason: 'no_rate' } : {}) };
}
// Shared gate (bin/subscription-quota.mjs --gate): ok | slow | hold.
export function gateLevel(quota, provider = 'anthropic', now = Date.now(), burn = windowBurn) {
  const { level } = brakeLevel(quota, provider, now, burn);
  return level >= 2 ? 'hold' : level === 1 ? 'slow' : 'ok';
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
