// r20 item 6: park and yield.
//
// A native permission ask that stays unanswered must not hold its parent forever.
// At NOTIFY_AFTER (10 min) the stall is logged once (workrelay session_notify
// already sends the user a stalled event). At PARK_AFTER (30 min) the ask is
// parked: it is never answered or rejected by the harness and stays answerable
// by a human, but a foreground parent waiting on that child (or a descendant)
// is released with an explicit blocked/incomplete result. Never auto-approve; since 0.4.0 an ask
// pending past HARNESS_ASK_TIMEOUT_MS is auto-denied (see ASK_TIMEOUT_MS).
import fs from 'node:fs';
import path from 'node:path';
import { statePath } from './paths.mjs';

// 0.3.3: asks that still reach a human are the real MUST-ASK cases, so a foreground parent is
// released after 30 s (was 5 min) and keeps working on other tasks while the ask is pending; the
// stall is logged on the first tick (was 3 min). Ticks run every 10 s.
// r26 item 2: a blocked foreground parent (usually the router) is released after
// 5 min (was 30) so it keeps consuming new incoming messages; the stall is
// logged at 3 min. HARNESS_PARK_AFTER_MS / HARNESS_PARK_NOTIFY_MS override.
const envMs = (name, fallback) => { const raw = process.env[name]; return typeof raw === 'string' && /^\d{1,8}$/.test(raw) ? Number(raw) : fallback; };
export const NOTIFY_AFTER_MS = envMs('HARNESS_PARK_NOTIFY_MS', 0);
export const PARK_AFTER_MS = envMs('HARNESS_PARK_AFTER_MS', 30_000);
// 0.4.0 (parity 4.4): safety net. An ask still pending after HARNESS_ASK_TIMEOUT_MS (default
// 15 min) is DENIED (never approved) so a child does not hold its context until a human appears.
export const ASK_TIMEOUT_MS = envMs('HARNESS_ASK_TIMEOUT_MS', 900_000);
export const ASK_TIMEOUT_PREFIX = 'ASK TIMEOUT DENY (harness auto-approve policy)';
export function askTimeoutMessage({ summary, pendingMs } = {}) {
  return `${ASK_TIMEOUT_PREFIX}: this permission ask (${summary ?? 'unknown action'}) was not answered within ${Math.round((pendingMs ?? 0) / 60_000)} min and was denied. ` +
    'Status: blocked, resumable. Record a resumable blocker carrying the exact command, continue other non-overlapping work, and do NOT retry variants or workarounds of this command.';
}
export const PARK_TICK_MS = 10_000;
export const PENDING_ASKS_FILE = statePath('asks', 'pending.json');
const REDACTIONS = [
  [/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|KEY|AUTH|CREDENTIAL|HMAC|COOKIE)[A-Za-z0-9_]*)=\S+/gi, '$1=[redacted]'],
  [/\b(authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie|header_value)\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?\S+/gi, '$1: [redacted]'],
  [/\b(bearer|basic)\s+\S+/gi, '$1 [redacted]'],
  [/(--?(?:token|password|passwd|api-key|apikey|key|secret|auth|hmac)(?:=|\s+))\S+/gi, '$1[redacted]'],
  [/(:\/\/[^\s:@/]+:)[^\s@/]+@/g, '$1[redacted]@'],
  [/\b[A-Za-z0-9_\-+/=]{24,}\b/g, '[redacted]'],
];
// A short, redacted, single-line description of what the ask wants.
export function askSummary(data = {}) {
  const kind = String(data.permission ?? data.type ?? data.action ?? 'unknown').slice(0, 40);
  const patterns = Array.isArray(data.patterns) ? data.patterns : (typeof data.pattern === 'string' ? [data.pattern] : []);
  const subject = patterns.length ? patterns.join(' ') : String(data.title ?? data.metadata?.command ?? '');
  const text = `${kind}: ${subject}`.replace(/[\r\n\t]+/g, ' ');
  const redacted = REDACTIONS.reduce((t, [re, to]) => t.replace(re, to), text);
  return redacted.length > 160 ? redacted.slice(0, 157) + '...' : redacted;
}
// Stable, documented file for other tools (workrelay queued_behind):
// {schemaVersion:1, updatedAt, heartbeatMs, pid, asks:[{requestID, sessionID, since, summary, stalled, parked, gaveUp?}]}
// 0.4.8 (M5): gaveUp:true marks an ask (still pending natively) whose timeout reject failed a full round of attempts; it is retried after a cool-down.
// 0.4.7 (M2): one writer per process, rewritten on every monitor tick (heartbeat), so updatedAt older
// than a few heartbeatMs means the writer stopped, not "no asks".
export function pendingAsksWriter({ file = PENDING_ASKS_FILE, heartbeatMs = PARK_TICK_MS } = {}) {
  return asks => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), heartbeatMs, pid: process.pid,
        asks: asks.map(a => ({ requestID: a.requestID, sessionID: a.sessionID, since: new Date(a.since).toISOString(), summary: a.summary, stalled: a.stalled, parked: a.parked,
          ...(a.gaveUp ? { gaveUp: true } : {}) })) }), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch { /* publishing state must not affect permissions */ }
  };
}
// 0.4.3: every project's plugin instance in one `opencode serve` process has its own park monitor and
// sees every permission.asked event, so each ask was logged once per loaded project (2 to 5 copies on the
// live service). Like execution-timing, keep one process-wide registry of written lines so an ask's
// stalled/parked/timeout outcome is logged once per file. Records without an ID are always written.
const MAX_PARK_KEYS = 8192;
// Old and new module instances can share this registry across a deploy without a restart: a shape change needs a new key (e.g. a '.v2' suffix).
const parkLogged = globalThis[Symbol.for('opencode-usage-harness.permission-park')] ??= { keys: new Set(), order: [] };
const parkLogKey = (file, record) => {
  const id = record?.requestID ?? record?.permissionID ?? record?.callID;
  const kind = record?.outcome ?? record?.event;
  return typeof id === 'string' && id && typeof kind === 'string' ? [path.resolve(file), record.sessionID ?? '', id, kind, record.rule ?? '', record.action ?? ''].join('\0') : undefined;
};

export function parkLogger({ file = statePath('telemetry', 'permission-park.jsonl') } = {}) {
  return record => {
    const key = parkLogKey(file, record);
    if (key) {
      if (parkLogged.keys.has(key)) return;
      parkLogged.keys.add(key); parkLogged.order.push(key);
      if (parkLogged.order.length > MAX_PARK_KEYS) parkLogged.keys.delete(parkLogged.order.shift());
    }
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    } catch { /* logging must not affect permissions */ }
  };
}

// 0.4.7 (M2): one park monitor per process. Each project's plugin instance is a separate module
// instance in one `opencode serve` process, and every instance used to run its own monitor, timer
// and pending.json writer over the same process-wide event stream: several 15-minute rejects per ask
// (the first from whichever project ticked first), an unbounded retry for an ask whose reply was
// missed, and last-writer-wins pending.json. Now the monitor lives in a globalThis registry (see
// parkMonitor), owns the attached instances and one timer, resolves each ask's directory from its
// session, prunes asks that the permission list no longer returns, and caps reject retries.
export const REJECT_MAX_ATTEMPTS = 3;
export const REJECT_BACKOFF_MS = [30_000, 120_000];
// 0.4.8 (Fable 0.4.7 M5): after REJECT_MAX_ATTEMPTS failed replies the ask is no longer dropped for
// good. It stays tracked (pending.json gaveUp:true) and a new round of attempts starts after
// REJECT_COOLDOWN_MS, up to REJECT_MAX_ROUNDS rounds per ask; the give-up is logged once.
export const REJECT_COOLDOWN_MS = 15 * 60_000;
export const REJECT_MAX_ROUNDS = 4;
// 0.4.8 (Fable 0.4.7 M4): every runtime call the monitor awaits (list, reply, session directory,
// waiter match, parent lookup) is raced against this timeout; a timeout counts as a failure, so one
// hung project no longer stops the monitor for every project. HARNESS_PARK_CALL_TIMEOUT_MS overrides.
export const PARK_CALL_TIMEOUT_MS = envMs('HARNESS_PARK_CALL_TIMEOUT_MS', 10_000);
export class ParkCallTimeout extends Error {}
export function withTimeout(call, ms, what = 'call') {
  let promise;
  try { promise = Promise.resolve(typeof call === 'function' ? call() : call); } catch (error) { return Promise.reject(error); }
  if (!(ms > 0)) return promise;
  let handle;
  const timeout = new Promise((_, rejectTimeout) => {
    handle = setTimeout(() => rejectTimeout(new ParkCallTimeout(`park monitor: ${what} timed out after ${ms} ms`)), ms);
    handle?.unref?.();
  });
  promise.catch(() => {}); // a late rejection after the timeout is not unhandled
  return Promise.race([promise, timeout]).finally(() => clearTimeout(handle));
}
const UNLISTED_DROP_AFTER = 2; // consecutive successful sweeps that did not list a tracked ask
const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

export function createParkMonitor({ now = Date.now, notifyAfter = NOTIFY_AFTER_MS, parkAfter = PARK_AFTER_MS, askTimeout = ASK_TIMEOUT_MS, log = () => {}, publish = () => {}, reject,
  sessionDirectory, maxRejectAttempts = REJECT_MAX_ATTEMPTS, rejectBackoffMs = REJECT_BACKOFF_MS,
  rejectCooldownMs = REJECT_COOLDOWN_MS, maxRejectRounds = REJECT_MAX_ROUNDS, callTimeoutMs = PARK_CALL_TIMEOUT_MS, parentSession } = {}) {
  const asks = new Map(); // requestID -> {sessionID, since, action, stalled, parked, ...}
  const waiters = new Set();
  const bounded = (call, what) => withTimeout(call, callTimeoutMs, what);
  const instances = new Map(); // token -> {directory, list, tickMs, setTimer, clearTimer}
  let timer; // {handle, owner, clearTimer}
  let ticking = false, sweeping;
  // r40 M3: one reject function per project directory, so one project never answers another
  // project's asks. `reject` (or setReject without a directory) serves asks with no known directory.
  const rejects = new Map();
  // 0.4.7: the owning directory comes from the ask's session (sessionDirectory), not from the
  // instance that saw the event (every instance sees every event). Fallbacks keep the safety net:
  // the instance that listed the ask, the default reject, then the most recently attached project.
  const rejectFor = async ask => {
    if (ask.ownerDirectory === undefined && typeof sessionDirectory === 'function') {
      try { const dir = await bounded(() => sessionDirectory(ask.sessionID), 'session directory'); if (typeof dir === 'string' && dir) ask.ownerDirectory = path.resolve(dir); } catch { /* fall back */ }
    }
    if (ask.ownerDirectory) {
      let best;
      for (const dir of rejects.keys()) if (inside(ask.ownerDirectory, path.resolve(dir)) && (!best || dir.length > best.length)) best = dir;
      if (best) return { fn: rejects.get(best), directory: best, via: 'session_directory' };
    }
    if (ask.directory !== undefined && rejects.has(ask.directory)) return { fn: rejects.get(ask.directory), directory: ask.directory, via: 'listed_by' };
    if (typeof reject === 'function') return { fn: reject, via: 'default' };
    const last = [...rejects].at(-1);
    return last ? { fn: last[1], directory: last[0], via: 'fallback' } : undefined;
  };
  // 0.4.8 (M5): when the owner is not known from the session directory, a failed reply is retried
  // through every other attached reject function (in parallel, each bounded) before it counts as a
  // failed attempt. The reply is always a reject by request ID, never an approval.
  const otherRejects = primary => {
    const seen = new Set([primary.fn]), out = [];
    for (const [directory, fn] of [...rejects].reverse()) if (!seen.has(fn)) { seen.add(fn); out.push({ fn, directory, via: 'other_project' }); }
    if (typeof reject === 'function' && !seen.has(reject)) out.push({ fn: reject, via: 'default' });
    return out;
  };
  const sendReject = async (target, request) => {
    try { await bounded(() => target.fn(request), 'reject reply'); return target; } catch { /* try the others */ }
    if (target.via === 'session_directory') return undefined;
    const others = otherRejects(target);
    if (!others.length) return undefined;
    try { return await Promise.any(others.map(other => bounded(() => other.fn(request), 'reject reply').then(() => other))); } catch { return undefined; }
  };
  const parentOf = async sessionID => {
    if (typeof parentSession !== 'function') return undefined;
    try { const parent = await bounded(() => parentSession(sessionID), 'parent lookup'); return typeof parent === 'string' && parent && parent !== sessionID ? parent : undefined; } catch { return undefined; }
  };
  const parkedRecord = (id, ask) => ({ requestID: id, sessionID: ask.sessionID, action: ask.action, ...(ask.summary ? { summary: ask.summary } : {}), pendingMs: now() - ask.since });
  const sync = () => { try { publish([...asks].map(([id, ask]) => ({ requestID: id, ...ask }))); } catch { /* ignore */ } };
  const offer = async record => {
    // 0.4.8 (M4): matches run in parallel, each bounded, so one hung waiter does not hold the others.
    await Promise.all([...waiters].map(async waiter => {
      let match = false;
      try { match = await bounded(() => waiter.match(record.sessionID), 'waiter match'); } catch { match = false; }
      // An ask answered while match() was awaiting is no longer parked: never release on it.
      if (match && asks.get(record.requestID)?.parked && waiters.delete(waiter)) waiter.resolve(record);
    }));
  };
  const startTimer = () => {
    if (timer || !instances.size) return;
    const [owner, inst] = instances.entries().next().value;
    const handle = inst.setTimer(() => { void monitor.sweep().catch(() => {}); }, inst.tickMs);
    handle?.unref?.();
    timer = { handle, owner, clearTimer: inst.clearTimer };
  };
  const monitor = {
    asked({ id, sessionID, action, summary, since = now(), directory, callID }) {
      if (!id || !sessionID || asks.has(id)) return;
      if (asks.size >= 4096) asks.delete(asks.keys().next().value);
      asks.set(id, { sessionID, action, ...(summary ? { summary } : {}), ...(directory ? { directory } : {}), ...(callID ? { callID } : {}), since, stalled: false, parked: false });
      sync();
    },
    replied(id) { if (asks.delete(id)) sync(); },
    setReject(fn, directory) { if (directory) rejects.set(directory, fn); else reject = fn; },
    pending() { return [...asks].map(([id, ask]) => ({ requestID: id, ...ask })); },
    forgetSession(sessionID) { let changed = false; for (const [id, ask] of asks) if (ask.sessionID === sessionID) changed = asks.delete(id) || changed; if (changed) sync(); },
    // One registration per plugin instance (project). The first attached instance's timer drives the
    // sweep; stop() of the owner hands the timer over to the next instance.
    attach({ directory, reply, list, tickMs = PARK_TICK_MS, setTimer = setInterval, clearTimer = clearInterval } = {}) {
      const token = Symbol('park-instance');
      const deny = typeof reply === 'function' ? ({ sessionID, requestID, message }) => reply({ sessionID, requestID, decision: 'reject', message }) : undefined;
      if (deny) monitor.setReject(deny, directory);
      instances.set(token, { directory, list, deny, tickMs, setTimer, clearTimer });
      startTimer();
      return token;
    },
    detach(token) {
      const inst = instances.get(token);
      if (!inst) return;
      instances.delete(token);
      if (inst.deny && inst.directory && rejects.get(inst.directory) === inst.deny) {
        rejects.delete(inst.directory);
        // Another live instance of the same project keeps serving its asks.
        for (const other of instances.values()) if (other.directory === inst.directory && other.deny) rejects.set(inst.directory, other.deny);
      }
      if (inst.deny && !inst.directory && reject === inst.deny) reject = undefined;
      if (timer?.owner === token) { try { timer.clearTimer(timer.handle); } catch { /* ignore */ } timer = undefined; startTimer(); }
    },
    instances() { return [...instances.values()].map(({ directory }) => ({ directory })); },
    timerOwner() { return timer ? instances.get(timer.owner)?.directory ?? null : undefined; },
    // r40 M3: asks pending across a reload never produce a new permission.asked event; list them
    // (permission.list for all sessions, then for each tracked session) from every attached instance.
    // 0.4.7: a tracked ask that UNLISTED_DROP_AFTER consecutive fully successful sweeps did not
    // return was answered elsewhere (missed permission.replied): drop it.
    async listPending() {
      const listing = [...instances.values()].filter(i => typeof i.list === 'function');
      if (!listing.length) return;
      const listData = value => Array.isArray(value) ? value : Array.isArray(value?.data) ? value.data : [];
      const before = new Set(asks.keys()), seen = new Set();
      let ok = 0, failed = 0;
      const sessions = [...new Set(monitor.pending().map(ask => ask.sessionID))];
      // 0.4.8 (M4): projects are listed in parallel and every call is bounded; a project whose call
      // times out is skipped for the rest of this sweep (counted as failed, so nothing is pruned).
      await Promise.all(listing.map(async inst => {
        for (const query of [{}, ...sessions.map(sessionID => ({ sessionID }))]) {
          let requests;
          try { requests = listData(await bounded(() => inst.list(query), 'permission list')); ok++; }
          catch (error) { failed++; if (error instanceof ParkCallTimeout) return; continue; }
          for (const data of requests) {
            if (!data?.id || !data?.sessionID) continue;
            seen.add(data.id);
            const created = Number(data.time?.created ?? data.createdAt);
            monitor.asked({ id: data.id, sessionID: data.sessionID, action: data.action ?? data.permission, summary: askSummary(data), directory: inst.directory, callID: data.source?.id,
              ...(Number.isFinite(created) && created > 0 ? { since: created } : {}) });
          }
        }
      }));
      if (!ok || failed) return;
      let changed = false;
      for (const id of before) {
        const ask = asks.get(id);
        if (!ask) continue;
        if (seen.has(id)) { ask.unlisted = 0; continue; }
        ask.unlisted = (ask.unlisted ?? 0) + 1;
        if (ask.unlisted >= UNLISTED_DROP_AFTER) { asks.delete(id); changed = true; }
      }
      if (changed) sync();
    },
    async sweep() {
      if (sweeping) return sweeping;
      sweeping = (async () => {
        try { await monitor.listPending(); } catch { /* best effort */ }
        return monitor.tick();
      })().finally(() => { sweeping = undefined; });
      return sweeping;
    },
    async tick() {
      if (ticking) return [];
      ticking = true;
      try { return await monitor.tickOnce(); } finally { ticking = false; }
    },
    async tickOnce() {
      const at = now(), events = [];
      for (const [id, ask] of asks) {
        const age = at - ask.since;
        if (!ask.stalled && age >= notifyAfter) {
          ask.stalled = true;
          const record = { at: new Date(at).toISOString(), outcome: 'stalled', ...parkedRecord(id, ask) };
          log(record); events.push(record);
        }
        if (!ask.parked && age >= parkAfter) {
          ask.parked = true;
          const record = { at: new Date(at).toISOString(), outcome: 'parked', ...parkedRecord(id, ask), answerable: true };
          log(record); events.push(record);
        }
      }
      // Safety net: deny (never approve) asks pending past askTimeout. Needs a reject function.
      // 0.4.7 (M2): one reject attempt per ask per tick (ticks are not reentrant), a failed attempt is
      // retried after a backoff. 0.4.8 (M5): after maxRejectAttempts the ask stays tracked (gaveUp) and
      // a new round starts after rejectCooldownMs, at most maxRejectRounds rounds; logged once.
      if (askTimeout > 0) {
        for (const [id, ask] of [...asks]) {
          if (ask.timedOut || ask.rejectExhausted || at - ask.since < askTimeout || (ask.retryAt ?? 0) > at) continue;
          const target = await rejectFor(ask);
          if (typeof target?.fn !== 'function') continue;
          if (!asks.has(id)) continue; // answered while the directory was resolved
          const base = parkedRecord(id, ask);
          const message = askTimeoutMessage(base);
          ask.attempts = (ask.attempts ?? 0) + 1;
          ask.totalAttempts = (ask.totalAttempts ?? 0) + 1;
          const via = await sendReject(target, { sessionID: ask.sessionID, requestID: id, message });
          if (!asks.has(id) && !via) continue; // answered elsewhere while the reply was pending
          const denied = Boolean(via), used = via ?? target;
          // 0.4.7: workrelay 0.6.0 deny-record fields (denyID, callID, ts) alongside the existing ones.
          const stamp = new Date(at).toISOString();
          const record = { at: stamp, ts: stamp, event: denied ? 'ask_timeout_denied' : 'ask_timeout_reply_failed', outcome: denied ? 'ask_timeout_denied' : 'ask_timeout_reply_failed',
            ...base, denyID: id, callID: ask.callID ?? null, permissionID: id, rule: 'ask_timeout', ...(ask.totalAttempts > 1 || !denied ? { attempt: ask.totalAttempts } : {}),
            ...(used.directory || used !== target ? { replyDirectoryVia: used.via } : {}) };
          if (denied) {
            ask.timedOut = true; asks.delete(id);
            const parentSessionID = await parentOf(ask.sessionID);
            const full = { ...record, ...(parentSessionID ? { parentSessionID } : {}) };
            log(full); events.push(full);
          } else if (ask.attempts >= maxRejectAttempts) {
            ask.rounds = (ask.rounds ?? 0) + 1; ask.attempts = 0;
            const exhausted = ask.rounds >= maxRejectRounds;
            if (exhausted) { ask.rejectExhausted = true; delete ask.retryAt; } else ask.retryAt = at + rejectCooldownMs;
            if (!ask.gaveUp) {
              ask.gaveUp = true;
              const parentSessionID = await parentOf(ask.sessionID);
              const full = { ...record, ...(parentSessionID ? { parentSessionID } : {}), gaveUp: true,
                ...(exhausted ? { retry: false } : { retry: true, retryAfterMs: rejectCooldownMs, maxRounds: maxRejectRounds }) };
              log(full); events.push(full);
            }
          } else ask.retryAt = at + (rejectBackoffMs[Math.min(ask.attempts - 1, rejectBackoffMs.length - 1)] ?? 0);
        }
      }
      // Heartbeat: publish on every tick so a reader can tell "no asks" from "writer stopped".
      sync();
      for (const [id, ask] of asks) if (ask.parked) await offer(parkedRecord(id, ask));
      return events;
    },
    // Resolves with the parked ask once any parked ask belongs to a session for which match(sessionID) is true.
    whenParked(match) {
      let waiter;
      const promise = new Promise(resolve => { waiter = { match, resolve }; waiters.add(waiter); });
      return { promise, cancel() { waiters.delete(waiter); } };
    },
  };
  return monitor;
}

// Session directory from the runtime session listing (read-only), cached; refreshed at most once a minute on a miss.
function runtimeSessionDirectory({ load = async () => (await import('./dispatch-registry.mjs')).runtimeSessions(), refreshMs = 60_000, clock = Date.now } = {}) {
  const dirs = new Map();
  let loadedAt = -Infinity, loading;
  return async sessionID => {
    if (dirs.has(sessionID)) return dirs.get(sessionID);
    if (clock() - loadedAt < refreshMs) return undefined;
    loadedAt = clock();
    loading ??= (async () => {
      try {
        const sessions = await load();
        if (dirs.size > 8192) dirs.clear();
        for (const s of Array.isArray(sessions) ? sessions : []) if (s?.id && typeof s.directory === 'string' && s.directory) dirs.set(s.id, s.directory);
      } catch { /* unknown directory: the fallbacks apply */ }
    })().finally(() => { loading = undefined; });
    await loading;
    return dirs.get(sessionID);
  };
}

// One monitor per process, shared by every plugin instance (project), the event subscribers and task
// dispatch, and across a release reload in the same process. Old and new module instances share this
// object, so a change to the monitor's shape or behaviour needs a new key (e.g. '.v2').
// 0.4.8: '.v2' (bounded calls, cool-down instead of drop). A 0.4.7 monitor left in the process by
// instances that were not stopped keeps its own '.v1' registry until they stop.
export const PARK_MONITOR_KEY = Symbol.for('opencode-usage-harness.park-monitor.v2');
export const parkMonitor = globalThis[PARK_MONITOR_KEY] ??= createParkMonitor({ log: parkLogger(), publish: pendingAsksWriter(), sessionDirectory: runtimeSessionDirectory(),
  // Low (Fable 0.4.7): timeout deny records carry parentSessionID. Lazy import: deny-records imports this module.
  parentSession: async sessionID => (await import('./deny-records.mjs')).parentSessionFor(sessionID) });

export function installParkYield(ctx, { monitor = parkMonitor, tickMs = PARK_TICK_MS, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  if (typeof ctx?.event?.subscribe !== 'function') return { stop() {} };
  const directory = ctx?.location?.directory;
  // The shared monitor is created without a permission client; this instance attaches its deny and list paths.
  const token = monitor.attach({ directory, tickMs, setTimer, clearTimer,
    reply: typeof ctx?.permission?.reply === 'function' ? request => ctx.permission.reply(request) : undefined,
    list: typeof ctx?.permission?.list === 'function' ? query => ctx.permission.list(query) : undefined });
  const controller = new AbortController();
  void monitor.sweep().catch(() => {});
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        const data = event?.data ?? {};
        if (event?.type === 'permission.asked' && data.id && data.sessionID) { monitor.asked({ id: data.id, sessionID: data.sessionID, action: data.action ?? data.permission, summary: askSummary(data), callID: data.source?.id }); void monitor.tick().catch(() => {}); }
        else if (event?.type === 'permission.replied') monitor.replied(data.requestID ?? data.id);
        // An aborted or deleted session's asks can no longer be answered; never park on them.
        else if (['session.deleted', 'session.execution.interrupted'].includes(event?.type) && (data.sessionID ?? data.id)) monitor.forgetSession(data.sessionID ?? data.id);
      }
    } catch { /* subscription closed */ }
  })();
  return { stop() { controller.abort(); monitor.detach(token); } };
}

// The parent-facing result for a parked foreground child. It is never a pass.
export function parkedResult({ parked, identity, collect }) {
  const minutes = Math.round(parked.pendingMs / 60_000);
  const content = `<subagent sessionID="${identity.sessionID}" state="blocked" agent="${identity.agent}" generation="${identity.generation}">\n` +
    `BLOCKED / INCOMPLETE: this child has waited ${minutes} min on permission request ${parked.requestID} (${parked.summary ?? parked.action ?? 'unknown action'}) in session ${parked.sessionID}. ` +
    `The ask is parked, not denied: it stays answerable by a human and the child resumes when it is answered.\n</subagent>\n\n` +
    `Harness park-and-yield: status blocked. This is NOT a pass: do not treat any verification, review or check from this child as passed or the task as complete. ` +
    `Continue other non-overlapping work or report the task blocked on human approval; after it is answered, collect with task_dispatch_collect(${JSON.stringify(collect)}).`;
  return { content, metadata: { ...identity, status: 'blocked', verdict: 'blocked', mode: 'parked', parked: { requestID: parked.requestID, sessionID: parked.sessionID, pendingMs: parked.pendingMs, ...(parked.summary ? { summary: parked.summary } : {}) }, collect },
    output: { sessionID: identity.sessionID, status: 'blocked', output: content } };
}
