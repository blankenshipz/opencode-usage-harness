// 0.4.7 (Fable dec6 M3, workrelay 0.6.0): one park-log record per hard deny, in the shape workrelay's
// session_notify reads from `session_notify.permission_park_log` (state/telemetry/permission-park.jsonl):
//   {event: ask_hard_denied|ask_timeout_denied, denyID, callID, permissionID, sessionID,
//    parentSessionID?, rule, action, ts, source?}
// denyID is stable: the tool callID when there is one (so workrelay reports the deny once), else the
// permission ID, else a hash of the session, source, rule and time.  Never put command text or secrets
// in a record.  Logging is best effort and never changes a decision.
import crypto from 'node:crypto';
import { parkLogger } from './park-yield.mjs';
import { runtimeSessions } from './dispatch-registry.mjs';

const MAX_PARENTS = 8192;
// sessionID -> parentID (string) or null for a root session.  Process-wide: sessions never change parent.
const parents = globalThis[Symbol.for('opencode-usage-harness.session-parents')] ??= new Map();
const pendingLookups = new Map();
// 0.4.8 (Fable 0.4.7 Low): negative cache.  A session missing from a listing is not looked up again
// for PARENT_MISS_TTL_MS, so repeated denies in an unlisted session no longer spawn the session reader
// every time.  Per session: the first deny in a new (not yet seen) session still triggers a listing.
export const PARENT_MISS_TTL_MS = 60_000;
const misses = new Map(); // sessionID -> time it was missing from a completed listing

const id = value => typeof value === 'string' && value ? value : undefined;

export function noteSession(info) {
  const sessionID = id(info?.id);
  if (!sessionID) return;
  if (!parents.has(sessionID) && parents.size >= MAX_PARENTS) parents.delete(parents.keys().next().value);
  parents.set(sessionID, id(info.parentID) ?? null);
}

export const cachedParent = sessionID => parents.get(sessionID) ?? undefined;
// dec10: {known, parentID} without any lookup (known && parentID null = a root session).
export const knownParent = sessionID => parents.has(sessionID) ? { known: true, parentID: parents.get(sessionID) ?? null } : { known: false, parentID: null };
// Root of a session from the cache only; undefined when any link is unknown.
export function cachedRoot(sessionID, maxDepth = 16) {
  let current = sessionID;
  for (let depth = 0; depth < maxDepth; depth++) {
    const link = knownParent(current);
    if (!link.known) return undefined;
    if (!link.parentID) return current;
    current = link.parentID;
  }
  return undefined;
}

// Parent of a child session, or undefined for a root (or when it cannot be found).  Uses the cache first,
// then one read-only session listing (shared by concurrent callers).
export async function parentSessionFor(sessionID, { lookup = runtimeSessions, clock = Date.now, missTtlMs = PARENT_MISS_TTL_MS } = {}) {
  if (!id(sessionID)) return undefined;
  if (parents.has(sessionID)) return parents.get(sessionID) ?? undefined;
  if (typeof lookup !== 'function') return undefined;
  let pending = pendingLookups.get(lookup);
  if (clock() - (misses.get(sessionID) ?? -Infinity) < missTtlMs) return undefined;
  if (!pending) {
    pending = (async () => {
      try {
        const sessions = await lookup();
        for (const session of Array.isArray(sessions) ? sessions : []) noteSession(session);
      } catch { /* no parent: the record is still written */ }
    })().finally(() => pendingLookups.delete(lookup));
    pendingLookups.set(lookup, pending);
  }
  await pending;
  if (!parents.has(sessionID)) {
    misses.delete(sessionID);
    if (misses.size >= MAX_PARENTS) misses.delete(misses.keys().next().value);
    misses.set(sessionID, clock());
  }
  return parents.get(sessionID) ?? undefined;
}

export function denyIDFor({ callID, permissionID, sessionID, source, rule, ts }) {
  return id(callID) ?? id(permissionID)
    ?? `deny_${crypto.createHash('sha256').update([sessionID ?? '', source ?? '', rule ?? '', ts ?? ''].join('\0')).digest('hex').slice(0, 32)}`;
}

export function denyRecord({ event = 'ask_hard_denied', sessionID, parentSessionID, callID, permissionID, rule, action, source, ts, reason }) {
  const at = typeof ts === 'number' ? new Date(ts).toISOString() : (id(ts) ?? new Date().toISOString());
  const record = {
    at, ts: at, event, denyID: denyIDFor({ callID, permissionID, sessionID, source, rule, ts: at }),
    callID: id(callID) ?? null, permissionID: id(permissionID) ?? null, sessionID: id(sessionID) ?? null,
    ...(id(parentSessionID) && parentSessionID !== sessionID ? { parentSessionID } : {}),
    rule: id(rule) ?? null, action: id(action) ?? null,
    ...(id(source) ? { source } : {}), ...(id(reason) ? { reason } : {}),
  };
  return record;
}

// Returns an async writer: resolves the parent session (when not given) and appends one record.
// Callers need not await it; it never throws.
export function createDenyLogger({ log = parkLogger(), lookup = runtimeSessions } = {}) {
  return async fields => {
    try {
      const parentSessionID = fields.parentSessionID ?? await parentSessionFor(fields.sessionID, { lookup });
      log(denyRecord({ ...fields, parentSessionID }));
    } catch { /* logging must not affect permissions */ }
  };
}
