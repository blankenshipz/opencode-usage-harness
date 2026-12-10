// dec10 (b1 M5, a3 M4): quota used% at the start and end of each session work burst.
//
// A burst starts with the first model step of a session after it was idle (or first seen) and
// ends at the next `session.idle`. One `start` row and one `idle` row per burst go to
// <state>/telemetry/session-quota.jsonl, with the account weekly and 5-hour used percent from the
// local quota cache (no network call; the subscription guard refreshes it on every Anthropic
// request) and the session's parentID/rootID when known. The delta between a burst's two rows is
// an upper bound on what that burst cost: other clients on the same subscription also count.
// State is process-wide, so several plugin instances observing the same events write one pair.
import { readCachedClaudeQuota } from './provider-quota.mjs';
import { knownParent, cachedRoot, noteSession, parentSessionFor } from './deny-records.mjs';

const bursts = globalThis[Symbol.for('opencode-usage-harness.session-quota.v1')] ??= new Map(); // sessionID -> {at, agent, provider, model}
const MAX_SESSIONS = 4096;

export function quotaGauge(pool) {
  const windows = Array.isArray(pool?.windows) ? pool.windows : [];
  const weekly = windows.find(w => w?.scope === 'account' && w.kind === 'weekly_all') ?? windows.find(w => w?.scope === 'account' && w.duration_minutes >= 10080);
  const session = windows.find(w => w?.scope === 'account' && w.kind === 'session');
  const num = v => Number.isFinite(v) ? v : null;
  return { weeklyUsed: num(weekly?.used_percent), weeklyResetsAt: weekly?.resets_at ?? null, sessionUsed: num(session?.used_percent),
    quotaCheckedAt: pool?.cache?.verified_at ?? pool?.checked_at ?? null, ...(pool?.cache?.stale ? { quotaStale: true } : {}) };
}
export function sessionLineage(sessionID) {
  const parent = knownParent(sessionID);
  if (!parent.known) { void parentSessionFor(sessionID).catch?.(() => {}); return { parentID: null, rootID: null }; }
  return { parentID: parent.parentID, rootID: cachedRoot(sessionID) ?? null };
}

export function createSessionQuotaRecorder({ append, readQuota = () => readCachedClaudeQuota(), now = () => Date.now(), lineage = sessionLineage } = {}) {
  const row = async (phase, sessionID, burst) => {
    let gauge = { weeklyUsed: null, weeklyResetsAt: null, sessionUsed: null, quotaCheckedAt: null };
    if (burst.provider === 'anthropic' || burst.provider === undefined) { try { gauge = quotaGauge(await readQuota()); } catch { /* unavailable: nulls */ } }
    const { parentID, rootID } = lineage(sessionID);
    append({ v: 1, at: new Date(now()).toISOString(), event: 'session_quota', phase, sessionID, parentID, rootID,
      agent: burst.agent ?? null, provider: burst.provider ?? null, model: burst.model ?? null,
      ...(phase === 'idle' ? { burstMs: Math.max(0, now() - burst.at) } : {}), ...gauge });
  };
  return {
    observe(event) {
      const data = event?.data ?? {};
      if (event?.type === 'session.created' || event?.type === 'session.updated') { const info = data.info ?? data; if (info?.id) noteSession(info); return undefined; }
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : undefined;
      if (!sessionID) return undefined;
      if (event.type === 'session.step.started') {
        if (bursts.has(sessionID)) return undefined;
        if (bursts.size >= MAX_SESSIONS) bursts.delete(bursts.keys().next().value);
        const burst = { at: now(), agent: typeof data.agent === 'string' ? data.agent : undefined, provider: data.model?.providerID, model: data.model?.id };
        bursts.set(sessionID, burst); // synchronously, before any await: other instances skip this burst
        return row('start', sessionID, burst).catch(() => {});
      }
      if (event.type === 'session.idle' || event.type === 'session.deleted') {
        const burst = bursts.get(sessionID);
        if (!burst) return undefined;
        bursts.delete(sessionID);
        return row('idle', sessionID, burst).catch(() => {});
      }
      return undefined;
    },
  };
}
export const resetSessionQuota = () => bursts.clear();
