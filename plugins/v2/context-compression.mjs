// Recoverable model-facing projections. Originals are local history artifacts;
// retrieval uses the native read tool, never a permission-bypassing plugin tool.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { statePath } from './paths.mjs';
import { compactToolText, MIN_CANDIDATE_CHARS } from './result-compactor.mjs';
import { createCompressionDiagnostics } from './compression-diagnostics.mjs';
import { isNativeAgent } from './agent-mode.mjs';
import { isUnsafeFileError, readRegularFile } from './bounded-read.mjs';

const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const key = e => JSON.stringify([e.sessionID, e.messageID, e.id]);
const marker = '[harness compacted';
// src/compression_metrics.py reads at most this many records; keep the two equal.
const MAX_RECORDS = 1024;
const MAX_STORE_BYTES = 128 * 1024 * 1024;
const RECORD_NAME = /^[a-f0-9]{64}$/;
// Eviction happens only when the store is full: unverifiable records first, then those
// past EXPIRED_AGE_MS, then those past MIN_RETENTION_MS. Younger records are never evicted.
const EXPIRED_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_RETENTION_MS = 60 * 60 * 1000;
// A small clock step may date a record in the future; beyond this the date is not credible.
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;
const EVICTION_TIERS = ['unverifiable', 'expired', 'capacity'];
const PENDING_PREFIX = '.pending-';
// A record moved aside while its replacement is published: ".pending-<reference>-<uuid>".
const MOVED_ASIDE_NAME = /^\.pending-([a-f0-9]{64})-[0-9a-f-]{36}$/;
const ABANDONED_PENDING_AGE_MS = 60 * 60 * 1000;
const MAX_PENDING_REMOVALS = 8;
// A lock without a readable PID may be mid-write; treat it as abandoned after this.
const UNREADABLE_LOCK_AGE_MS = 60 * 1000;
// A lock that names a live PID but no process identity (written by 0.4.16, or without /proc)
// may belong to a reused PID; no write takes this long.
const LEGACY_LOCK_AGE_MS = 15 * 60 * 1000;
const MAX_LOCK_BYTES = 128;
// "<pid>" or "<pid> <identity>". Harness 0.4.16 cannot parse the second form and removes such
// a lock once it is 60 seconds old. That is acceptable: a write takes far less.
const LOCK_CONTENT = /^([1-9]\d{0,9})(?: ([\w:-]{1,80}))?$/;
// No process can have a larger PID, so a lock naming one is unreadable.
const MAX_PID = 2 ** 31 - 1;
// Locks this process created but failed to remove. They name a live process, so without this
// record they would keep every writer out until it exits. Module-level for the same reason as
// writerQueues. Entries go when the lock does; the cap covers locks removed by someone else.
const leakedLocks = new Set();
const MAX_LEAKED_LOCKS = 64;
const lockId = stat => `${stat.dev}:${stat.ino}:${stat.mtimeMs}`;
// Read caps for stored files; src/compression_metrics.py uses the same metadata cap. Inputs
// are at most 1 MiB, and JSON escaping makes chunks.jsonl at most about six times larger.
const MAX_METADATA_BYTES = 4096;
const MAX_ORIGINAL_BYTES = 1024 * 1024;
const MAX_CHUNKS_BYTES = 8 * 1024 * 1024;
// Writers of one store in this process, running and waiting.
const MAX_QUEUED_WRITERS = 32;
// How long a write waits for earlier ones before the result is left uncompressed.
const MAX_QUEUE_WAIT_MS = 2000;
const TIMED_OUT = Symbol('queue wait timed out');
const SCAN_WORKERS = 8;
// Outputs that must reach the model verbatim: source text that edits anchor on
// (read) and dispatch, intent, outcome and check-receipt control records.
// Edit/write/patch confirmations are simply too small to compress.
export const PROTECTED_TOOLS = new Set(['read', 'task_dispatch', 'task_dispatch_collect', 'task_dispatch_status', 'task_dispatch_cancel',
  'task_dispatch_template', 'task_dispatch_reconcile_terminal', 'task_intent', 'task_outcome', 'task_artifact', 'task_contract',
  'check_prepare', 'check_status', 'large_file_check', 'large_file_allow_direct', 'large_file_json', 'large_file_summary']);
// Harness diagnostics with JSON results; a projection keeps the original saved.
const JSON_TOOLS = new Set(['harness_health', 'subscription_quota', 'codex_quota', 'model_status', 'repo_identity']);
// CodeMode calls into protected tools get value-preserving projections only.
const PROTECTED_CALL = new RegExp(String.raw`\btools\.(?:${[...PROTECTED_TOOLS].join('|')})\b`);
export const losslessOnly = event => event.tool === 'execute' && typeof event.input?.code === 'string' && PROTECTED_CALL.test(event.input.code);

// Shell arguments for structured commands: bare words or simple quoted strings
// without expansion. Pipes, redirection and substitution disqualify a command.
const SHELL_ARG = String.raw`(?:[\w./:@,+=~^%-]|'[^'\n]*'|"[^"$\x60\\\n]*")+`;
const GIT_PREFIX = String.raw`git(?:\s+(?:-C\s+${SHELL_ARG}|--no-pager|-c\s+${SHELL_ARG}))*`;
const ARGS = String.raw`(?:\s+${SHELL_ARG})*`;
const SEARCH_COMMAND = new RegExp(String.raw`^(?:rg|grep|egrep|${GIT_PREFIX}\s+grep)${ARGS}(?:\s+2>\/dev\/null)?$`);
const GIT_SUMMARY_SEGMENT = new RegExp(String.raw`^${GIT_PREFIX}\s+(?:status|log|diff|show|branch|shortlog|stash\s+list|rev-parse|remote|tag)${ARGS}$`);
const GIT_PATCH_FLAG = /(?:^|\s)(?:-p|-u|--patch|--patch-with-stat|--cc|-c)(?:\s|$)/;
const GIT_SUMMARY_FLAG = /(?:^|\s)--(?:stat|shortstat|numstat|name-only|name-status|summary|dirstat)\b|(?:^|\s)(?:-s|--no-patch)(?:\s|$)/;
// Compound status/log/diff-summary commands, optionally joined by echo
// separators. A segment that can print a patch keeps the native result.
function gitSummaryCommand(command) {
  const segments = command.replace(/\s+2>&1(?=\s|$)/g, '').split(/\s*(?:&&|;|\n)\s*/).filter(Boolean);
  let git = 0;
  for (const segment of segments) {
    if (new RegExp(String.raw`^echo${ARGS}$`).test(segment)) continue;
    if (!GIT_SUMMARY_SEGMENT.test(segment)) return false;
    const sub = segment.replace(new RegExp(String.raw`^${GIT_PREFIX}\s+`), '');
    if (/^(?:diff|show)\b/.test(sub) && !GIT_SUMMARY_FLAG.test(sub)) return false;
    if (/^(?:log|show)\b/.test(sub) && GIT_PATCH_FLAG.test(sub.replace(/^\S+/, ''))) return false;
    git++;
  }
  return git > 0;
}

export function compressionKind(event) {
  // No speculative classification of third-party tools: unknown means unchanged.
  if (event.tool === 'execute' || JSON_TOOLS.has(event.tool)) return 'json';
  if (['grep', 'glob'].includes(event.tool)) return event.tool;
  if (event.tool === 'shell') {
    const command = event.input?.command;
    // Exact repeats only for an uncomplicated test/build command. Shell scripts,
    // source reads, pipes and redirection are deliberately excluded.
    if (typeof command !== 'string') return 'json';
    const trimmed = command.trim();
    if (gitSummaryCommand(trimmed)) return 'git';
    if (SEARCH_COMMAND.test(trimmed)) return 'search';
    if (/^git diff(?:\s+(?:--[\w-]+(?:=[\w./:@,+-]+)?|[\w./:@,+-]+))*\s*$/.test(trimmed)) return 'diff';
    return /^(?:npm (?:test|run (?:test|build|lint|typecheck))|pnpm (?:test|build|lint|typecheck)|bun test|pytest|python3? -m (?:pytest|unittest)|cargo (?:test|check|build)|go test)(?:\s+[\w./=@,:+-]+)*\s*$/.test(trimmed) ? 'shell' : 'json';
  }
}

// Size and creation time of one published record. `created` is null when the metadata is
// definitively missing, corrupt or not a small regular file. Any other failure (EMFILE,
// EACCES) is transient: the record still takes a slot, but it is not evictable and is read
// again on the next write.
async function readRecord(io, record) {
  let size = 0;
  try {
    for (const file of await io.readdir(record)) size += (await io.lstat(path.join(record, file))).size;
  } catch (error) { return error.code === 'ENOENT' ? undefined : { size, transient: true }; }
  try {
    const value = JSON.parse(await readRegularFile(io, path.join(record, 'metadata.json'), MAX_METADATA_BYTES))?.created_ms;
    return { size, created: Number.isFinite(value) ? value : null };
  } catch (error) {
    const unverifiable = error.code === 'ENOENT' || error instanceof SyntaxError || isUnsafeFileError(error);
    return unverifiable ? { size, created: null } : { size, transient: true };
  }
}

function evictionTier({ created, transient }, now, minRetentionMs) {
  if (transient) return undefined;
  if (created === null || created - now > MAX_FUTURE_MS) return 'unverifiable';
  const age = now - created;
  if (age <= minRetentionMs) return undefined;
  return age > EXPIRED_AGE_MS ? 'expired' : 'capacity';
}

// Every record that may be evicted, in eviction order: by tier, oldest first within one.
function evictionCandidates(records, now, minRetentionMs) {
  const found = [];
  for (const [name, record] of records) {
    const tier = evictionTier(record, now, minRetentionMs);
    if (tier) found.push({ name, tier, size: record.size, created: record.created ?? 0 });
  }
  return found.sort((a, b) => EVICTION_TIERS.indexOf(a.tier) - EVICTION_TIERS.indexOf(b.tier) || a.created - b.created);
}

// Unpublished leftovers of a crashed writer. The caller holds the writer lock, so the
// age guard only matters for a writer whose lock was taken over as stale. A record that was
// moved aside and never replaced is put back whatever its age, because a marker the model has
// seen may point into it. Returns whether any record was put back.
async function removeAbandonedPending(io, directory, entries, now) {
  let attempts = 0, restored = false;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(PENDING_PREFIX)) continue;
    const pending = path.join(directory, entry.name);
    try {
      const reference = MOVED_ASIDE_NAME.exec(entry.name)?.[1];
      if (reference) {
        const destination = path.join(directory, reference);
        const missing = await io.lstat(destination).then(() => false, error => {
          if (error.code === 'ENOENT') return true;
          throw error;
        });
        if (missing) {
          await io.rename(pending, destination);
          restored = true;
          continue;
        }
      }
      // The cap is on removals only; it must not keep a later record from being put back.
      if (attempts >= MAX_PENDING_REMOVALS) continue;
      if (now - (await io.lstat(pending)).mtimeMs <= ABANDONED_PENDING_AGE_MS) continue;
      attempts++;
      await io.rm(pending, { recursive: true, force: true });
    } catch { /* Best effort: a later write retries. */ }
  }
  return restored;
}

// Distinguishes a process from a later one with the same PID: its start time, and the boot
// that start time is relative to. Undefined when it cannot be determined.
async function readProcessIdentity(io, pid) {
  try {
    // procfs reports size 0, so readRegularFile() does not work here. The command name is in
    // parentheses and may itself contain spaces and parentheses.
    const stat = await io.readFile(`/proc/${pid}/stat`, 'utf8');
    const started = stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ')[19];
    if (!/^\d+$/.test(started)) return undefined;
    // Only an absent boot ID is left out. After a transient failure the identity is unknown:
    // a shorter one would not match, and a live lock would look stale.
    const boot = await io.readFile('/proc/sys/kernel/random/boot_id', 'utf8')
      .catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    return boot.trim() ? `${boot.trim()}:${started}` : started;
  } catch { return undefined; }
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; } // EPERM: alive, owned by another user.
}

// True when the lock's owner is gone, or is this process and failed to remove it. The lock is
// re-checked just before removal so a lock another process has replaced in the meantime is
// left alone.
async function removeStaleLock(io, lockPath, identityOf) {
  let leaked;
  try {
    const before = await io.lstat(lockPath);
    if (!before.isFile()) return false;
    const id = lockId(before);
    if (leakedLocks.has(id)) leaked = id;
    else {
      const age = Date.now() - before.mtimeMs;
      // An oversized lock is unparseable. Any unsafe-file error from the read itself means the
      // lock was replaced since lstat, so it counts as busy.
      let owner = before.size > MAX_LOCK_BYTES ? null
        : LOCK_CONTENT.exec((await readRegularFile(io, lockPath, MAX_LOCK_BYTES)).trim());
      if (owner && Number(owner[1]) > MAX_PID) owner = null;
      if (!owner) {
        if (age <= UNREADABLE_LOCK_AGE_MS) return false;
      } else if (processAlive(Number(owner[1]))) {
        if (owner[2]) {
          const identity = await identityOf(Number(owner[1]));
          if (!identity || identity === owner[2]) return false; // Unknown counts as live.
        } else if (age <= LEGACY_LOCK_AGE_MS) return false;
      }
    }
    const after = await io.lstat(lockPath);
    if (after.ino !== before.ino || after.mtimeMs !== before.mtimeMs) return false;
    await io.unlink(lockPath);
    leakedLocks.delete(leaked);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') return false;
    leakedLocks.delete(leaked);
    return true; // Released meanwhile: retry the open.
  }
}

// Removes and closes this writer's own lock. If it was taken over as stale, the lock now at
// that path belongs to another writer and stays. The handle stays open until the end so that
// the inode number cannot be reused by such a lock. A failure is retried once, including the
// ownership check, because a lock left behind keeps other processes out.
async function releaseLock(io, lockPath, lock, mine) {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // Without `mine` the write failed right after creating the lock, too early for a takeover.
        const current = mine && await io.lstat(lockPath);
        if (!mine || (current.dev === mine.dev && current.ino === mine.ino)) await io.unlink(lockPath);
        return;
      } catch (error) { if (error.code === 'ENOENT') return; } // Already gone.
    }
    // Left for this process's next write to remove.
    if (mine) {
      leakedLocks.add(lockId(mine));
      if (leakedLocks.size > MAX_LEAKED_LOCKS) leakedLocks.delete(leakedLocks.values().next().value);
    }
  } finally { await lock.close(); }
}

// True only for a real directory that definitely has no metadata.json. Records are published
// by atomic rename, so such a record is damaged, never mid-write.
async function lacksMetadata(io, destination) {
  try { if (!(await io.lstat(destination)).isDirectory()) return false; } catch { return false; }
  try { await io.lstat(path.join(destination, 'metadata.json')); return false; }
  catch (error) { return error.code === 'ENOENT'; }
}

// Writers in this process take turns, so they do not reject each other on the file lock.
// Module-level because one process can hold several stores on the same directory.
const writerQueues = new Map();
// The result of run() once earlier writers under this name finish, or TIMED_OUT when its turn
// does not come within waitMs; run() is then never called. Undefined, without waiting, when too
// many are queued or the current writer has already run for longer than waitMs. A writer that
// has started is never timed out, and a failing one rejects only its own caller.
function enqueueWriter(name, run, { waitMs }) {
  const queue = writerQueues.get(name) ?? { tail: Promise.resolve(), waiting: 0, runningSince: undefined };
  if (queue.waiting >= MAX_QUEUED_WRITERS) return undefined;
  if (queue.runningSince !== undefined && performance.now() - queue.runningSince > waitMs) return undefined;
  writerQueues.set(name, queue);
  queue.waiting++;
  // Called once per job: when it is abandoned, or when it has finished running.
  const leave = () => { if (--queue.waiting === 0 && writerQueues.get(name) === queue) writerQueues.delete(name); };
  let state = 'waiting', timer;
  const timedOut = new Promise(resolve => {
    timer = setTimeout(() => {
      if (state !== 'waiting') return;
      state = 'abandoned';
      run = undefined; // The queue keeps this job until its turn; do not keep the payload too.
      leave(); resolve(TIMED_OUT);
    }, waitMs);
    timer.unref?.();
  });
  const result = queue.tail.then(async () => {
    if (state === 'abandoned') return TIMED_OUT;
    state = 'running'; clearTimeout(timer);
    queue.runningSince = performance.now();
    try { return await run(); } finally { queue.runningSince = undefined; leave(); }
  });
  queue.tail = result.then(() => {}, () => {});
  return Promise.race([result, timedOut]);
}

export function createOutputStore(directory = statePath('tool-output-store'), options = {}) {
  const io = options.io ?? fs;
  const maxRecords = options.maxRecords ?? MAX_RECORDS;
  const maxBytes = options.maxBytes ?? MAX_STORE_BYTES;
  const reserveBytes = options.reserveBytes ?? 256 * 1024 * 1024;
  const now = options.now ?? Date.now;
  const minRetentionMs = options.minRetentionMs ?? MIN_RETENTION_MS;
  const queueWaitMs = options.queueWaitMs ?? MAX_QUEUE_WAIT_MS;
  const processIdentity = options.processIdentity ?? (pid => readProcessIdentity(io, pid));
  let ownIdentity; // Cannot change while this process runs; a failed read is tried again.
  const identityOf = async pid => {
    if (pid !== process.pid) return processIdentity(pid);
    return ownIdentity ??= await processIdentity(pid);
  };
  // Records are published by atomic rename and never modified, so each is read once per
  // process: by warm() before this store's first write, or by scan() under the writer lock,
  // which also drops records that have since been removed. If another process evicts and
  // republishes the same reference between two writes here, the cached age is too old and the
  // record may be evicted early; that is rare, bounded to that record and otherwise harmless.
  const known = new Map();
  // Reads the existing records before the first write takes the lock, so a cold scan does not
  // keep other processes out. Best effort: scan() reads whatever is missing here.
  const warm = async () => {
    try {
      const names = (await io.readdir(directory, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && RECORD_NAME.test(entry.name)).map(entry => entry.name);
      await Promise.all(Array.from({ length: SCAN_WORKERS }, async () => {
        for (let name; (name = names.pop()) !== undefined;) {
          const record = await readRecord(io, path.join(directory, name));
          if (record && !record.transient) known.set(name, record);
        }
      }));
    } catch { /* scan() reports a real failure. */ }
  };
  let warming;
  // Every published record, including those that could not be read this time.
  const scan = async entries => {
    const records = new Map();
    for (const entry of entries) {
      // masked/ has its own budget and pruning.
      if (!entry.isDirectory() || !RECORD_NAME.test(entry.name)) continue;
      const record = known.get(entry.name) ?? await readRecord(io, path.join(directory, entry.name));
      if (!record) continue; // Removed since the listing.
      records.set(entry.name, record);
      if (!record.transient) known.set(entry.name, record);
    }
    for (const name of known.keys()) if (!records.has(name)) known.delete(name);
    return records;
  };
  // Runs in this process's writer queue, one call at a time per directory.
  const publish = async ({ event, original, compacted, projected, hash, reference, destination, chunksPath, skip }) => {
    // Nonblocking between processes: optional compression never waits for another one.
    const lockPath = path.join(directory, '.writer.lock');
    const identity = await identityOf(process.pid);
    let lock;
    for (let attempt = 0; !lock; attempt++) {
      try { lock = await io.open(lockPath, 'wx', 0o600); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (attempt > 0 || !await removeStaleLock(io, lockPath, identityOf)) return skip('store_busy');
      }
    }
    let mine, temporary;
    try {
      mine = await lock.stat();
      await lock.writeFile(identity ? `${process.pid} ${identity}` : String(process.pid));
      mine = await lock.stat(); // The write changed the mtime, which is part of lockId().
      try {
        for (const file of [destination, path.join(destination, 'metadata.json'), path.join(destination, 'original.txt'), chunksPath]) {
          if ((await io.lstat(file)).isSymbolicLink()) throw new Error('unsafe cached artifact');
        }
        const saved = JSON.parse(await readRegularFile(io, path.join(destination, 'metadata.json'), MAX_METADATA_BYTES));
        if (saved?.digest === hash && saved.projected_chars === projected.length &&
            digest(await readRegularFile(io, path.join(destination, 'original.txt'), MAX_ORIGINAL_BYTES)) === hash &&
            digest(await readRegularFile(io, chunksPath, MAX_CHUNKS_BYTES)) === saved.chunks_digest) return projected;
        return skip('snapshot_conflict');
      } catch (error) {
        if (isUnsafeFileError(error)) throw new Error('unsafe cached artifact');
        if (error instanceof SyntaxError) return skip('snapshot_conflict');
        if (error.code !== 'ENOENT') throw error;
      }
      let entries = await io.readdir(directory, { withFileTypes: true });
      if (await removeAbandonedPending(io, directory, entries, now())) {
        entries = await io.readdir(directory, { withFileTypes: true }); // Count what was put back.
      }
      const records = await scan(entries);
      // A duplicate without metadata is replaced below, so it neither takes a slot nor counts
      // toward the budget; otherwise replacing it could evict another record.
      const broken = await lacksMetadata(io, destination);
      if (broken) records.delete(reference);
      let used = 0;
      for (const { size } of records.values()) used += size;
      // Native read clamps each line at 2,000 code units. Budget escaped JSON,
      // not raw characters, and iterate code points to retain surrogate pairs.
      const chunks = []; let chunk = '', encodedLength = 2;
      for (const character of original) {
        const size = JSON.stringify(character).length - 2;
        if (encodedLength + size > 1800) { chunks.push(JSON.stringify(chunk)); chunk = ''; encodedLength = 2; }
        chunk += character; encodedLength += size;
      }
      if (chunk) chunks.push(JSON.stringify(chunk));
      const chunkText = chunks.join('\n') + '\n';
      const created = now();
      const metadata = JSON.stringify({ version: 1, reference, session_id: event.sessionID, created_ms: created,
        strategy: compacted.strategy, digest: hash, chunks_digest: digest(chunkText), original_chars: original.length, projected_chars: projected.length,
        projected_digest: digest(projected) }); // Binds the record to the exact model-facing text.
      // Readers refuse larger metadata, so such a record could never be used or verified.
      if (Buffer.byteLength(metadata) > MAX_METADATA_BYTES) return skip('metadata_over_budget');
      const bytes = Buffer.byteLength(original) + Buffer.byteLength(chunkText) + Buffer.byteLength(metadata);
      if (records.size >= maxRecords || used + bytes > maxBytes) {
        const candidates = evictionCandidates(records, created, minRetentionMs).filter(x => x.name !== reference);
        let reclaimableRecords = candidates.length;
        let reclaimableBytes = candidates.reduce((sum, x) => sum + x.size, 0);
        const evicted = new Map();
        let blocked;
        while (records.size >= maxRecords || used + bytes > maxBytes) {
          // Before each deletion, check that the remaining candidates can make room:
          // nothing is deleted when they cannot. A failed removal moves on to the next one, and
          // if the rest then cannot make room, records already evicted stay evicted.
          if (records.size - reclaimableRecords >= maxRecords) { blocked = 'store_record_limit'; break; }
          if (used - reclaimableBytes + bytes > maxBytes) { blocked = 'store_byte_limit'; break; }
          const { name, tier, size } = candidates.shift();
          reclaimableRecords--; reclaimableBytes -= size;
          known.delete(name); // A failed removal may be partial, so read it again next time.
          try { await io.rm(path.join(directory, name), { recursive: true, force: true }); } catch { continue; }
          records.delete(name); used -= size;
          evicted.set(tier, (evicted.get(tier) ?? 0) + 1);
        }
        for (const [reason, count] of evicted) {
          try { options.onEvicted?.({ sessionID: event.sessionID, reason, count }); } catch { /* Telemetry only. */ }
        }
        if (blocked) return skip(blocked);
      }
      const space = await io.statfs(directory);
      if (space.bavail * space.bsize < reserveBytes + bytes) return skip('disk_reserve');
      temporary = await io.mkdtemp(path.join(directory, PENDING_PREFIX));
      await io.chmod(temporary, 0o700);
      for (const [name, content] of [['original.txt', original], ['chunks.jsonl', chunkText], ['metadata.json', metadata]]) {
        const handle = await io.open(path.join(temporary, name), 'wx', 0o600);
        try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
      }
      const pendingDirectory = await io.open(temporary, 'r');
      try { await pendingDirectory.sync(); } finally { await pendingDirectory.close(); }
      // Moved aside only now: until here a skipped write leaves its chunks readable.
      let aside;
      if (broken && await lacksMetadata(io, destination)) {
        known.delete(reference);
        const target = path.join(directory, `${PENDING_PREFIX}${reference}-${crypto.randomUUID()}`);
        await io.rename(destination, target);
        aside = target;
      }
      try { await io.rename(temporary, destination); }
      catch (error) {
        // If the retry fails too, removeAbandonedPending() puts it back on a later write.
        if (aside) await io.rename(aside, destination).catch(() => io.rename(aside, destination)).catch(() => {});
        // A partly removed record is still in the way, left by an eviction that failed.
        if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') return skip('snapshot_conflict');
        throw error;
      }
      temporary = undefined;
      known.set(reference, { size: bytes, created });
      const parent = await io.open(directory, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
      // Best effort: removeAbandonedPending() handles a leftover.
      if (aside) await io.rm(aside, { recursive: true, force: true }).catch(() => {});
      options.onPublished?.({ sessionID: event.sessionID, chunksPath });
      return projected;
    } finally {
      if (temporary) await io.rm(temporary, { recursive: true, force: true }).catch(() => {});
      await releaseLock(io, lockPath, lock, mine);
    }
  };
  return async (event, index, original, compacted, onSkip = () => {}) => {
    const skip = reason => { try { onSkip(reason); } catch {} return undefined; };
    const hash = digest(original);
    const reference = digest(JSON.stringify([event.sessionID, event.messageID, event.id, index, hash]));
    const destination = path.join(directory, reference);
    const chunksPath = path.join(destination, 'chunks.jsonl');
    const preservation = compacted.preservation ?? (compacted.lossless === false
      ? 'unchanged context omitted; every file, hunk, and changed line retained; this preview is not an applyable patch.'
      : 'all values/entries retained.');
    // Keep the marker short: it is paid on every projection.
    const projected = `${compacted.text}\n${marker} ${compacted.strategy}; ${preservation} Original: native read ${chunksPath} offset=1 limit=3; strip "N: " prefixes, JSON-decode each line, concatenate. Snapshot, not current source.]`;
    // Include the retrieval instructions in the saving; compression must pay for itself.
    if (Buffer.byteLength(projected) > 24 * 1024 || projected.split('\n').length > 1500) return skip('projection_over_budget');
    if (original.length - projected.length < 512 || projected.length > original.length * 0.85) return skip('no_net_saving');
    await io.mkdir(directory, { recursive: true, mode: 0o700 });
    if ((await io.lstat(directory)).isSymbolicLink()) throw new Error('unsafe output store');
    await io.chmod(directory, 0o700);
    await (warming ??= warm());
    const job = { event, original, compacted, projected, hash, reference, destination, chunksPath, skip };
    // One queue per real directory, however the caller spells it. Only the key is resolved:
    // stored paths and markers keep the caller's spelling, which readers compare as a string.
    const queueKey = await (io.realpath ?? fs.realpath)(directory).catch(() => path.resolve(directory));
    const queued = enqueueWriter(queueKey, () => publish(job), { waitMs: queueWaitMs });
    if (!queued) return skip('store_busy');
    // publish() reports its own skip reason and returns undefined, so only a timeout is busy.
    const result = await queued;
    return result === TIMED_OUT ? skip('store_busy') : result;
  };
}

export async function installContextCompression(ctx, options = {}) {
  if (typeof ctx.tool?.hook !== 'function') return () => {}; // Older runtimes retain native output.
  const diagnostics = options.diagnostics ?? createCompressionDiagnostics();
  const roots = new Map(), mcpNamespaces = new Set();
  const snapshotDirectory = options.snapshotDirectory ?? (options.save ? undefined : statePath('tool-output-store'));
  // Which store an exact artifact path belongs to: 'compressed', 'masked' or neither.
  const originalStore = requested => {
    if (typeof requested !== 'string' || typeof snapshotDirectory !== 'string') return undefined;
    if (!['chunks.jsonl', 'original.txt'].includes(path.basename(requested))) return undefined;
    const record = path.dirname(requested), root = path.dirname(record);
    if (!RECORD_NAME.test(path.basename(record))) return undefined;
    if (root === snapshotDirectory) return 'compressed';
    return root === path.join(snapshotDirectory, 'masked') ? 'masked' : undefined;
  };
  const controller = new AbortController();
  const observe = event => {
    try { diagnostics?.record?.(event); } catch { /* Telemetry is never on the result path. */ }
  };
  const save = options.save ?? createOutputStore(snapshotDirectory, {
    onEvicted: eviction => observe({ type: 'store_eviction', ...eviction }),
  });
  // Identify MCP registrations from native namespace metadata, never name guesses.
  if (typeof ctx.mcp?.transform === 'function') {
    await ctx.mcp.transform(editor => {
      mcpNamespaces.clear();
      for (const [server] of editor.list()) mcpNamespaces.add(server.replace(/[^a-zA-Z0-9_-]/g, '_'));
    });

  }
  if (typeof ctx.event?.subscribe === 'function') void (async () => {
    try { for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
      const data = event.data;
      if (data?.executed === false && ['session.tool.success', 'session.tool.failed'].includes(event.type)) {
        roots.delete(key({ sessionID: data.sessionID, messageID: data.assistantMessageID, id: data.id }));
      }
    } } catch { /* Observer failure only reduces compression coverage. */ }
  })();
  await ctx.tool.hook('execute.before', event => {
    if (isNativeAgent(event.agent)) return;
    const id = key(event), current = roots.get(id);
    if (current) { current.depth++; return; }
    // Bounded tracking. When busy, skip new roots instead of evicting active ones.
    if (roots.size < 2048) roots.set(id, { tool: event.tool, depth: 1 });
  });
  await ctx.tool.hook('execute.after', async event => {
    if (isNativeAgent(event.agent)) return;
    const started = Date.now();
    let blockStarted = started;
    const id = key(event), current = roots.get(id);
    const store = event.tool === 'read' ? originalStore(event.input?.path) : undefined;
    if (store && event.status !== 'completed') observe({ type: 'original_read_failed', sessionID: event.sessionID });
    else if (store) observe({ type: 'native_original_retrieval', sessionID: event.sessionID, ...(store === 'masked' && { reason: 'masked' }) });
    if (!current) { observe({ type: 'candidate', sessionID: event.sessionID, reason: 'missing_root_tracking', processingMs: Date.now() - started }); return; }
    if (--current.depth > 0) return; // CodeMode leaves must keep even fallback text untouched.
    roots.delete(id);
    if (current.tool !== event.tool) { observe({ type: 'candidate', sessionID: event.sessionID, reason: 'tool_changed', processingMs: Date.now() - started }); return; }
    if (event.status !== 'completed') { observe({ type: 'candidate', sessionID: event.sessionID, reason: 'not_completed', processingMs: Date.now() - started }); return; }
    try {
      let kind = compressionKind(event);
      if (!kind && mcpNamespaces.size && typeof ctx.tool.list === 'function') {
        // Consult the settled catalog: MCP transforms may register after ours,
        // and reconnects can replace tools without re-running plugin setup.
        const tools = await ctx.tool.list();
        const nativeMcp = tools.some(tool => mcpNamespaces.has(tool.options?.namespace) &&
          `${tool.options.namespace}_${tool.name.replace(/[^a-zA-Z0-9_-]/g, '_')}` === event.tool);
        if (nativeMcp) kind = 'json';
      }
      if (!kind) {
        const protectedTool = PROTECTED_TOOLS.has(event.tool);
        const content = event.result?.content;
        const originalChars = typeof content === 'string' ? content.length : undefined;
        observe({ type: 'candidate', sessionID: event.sessionID, reason: protectedTool ? 'protected_tool' : 'unsupported_tool',
          processingMs: Date.now() - started, originalChars }); return;
      }
      const content = event.result.content;
      const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
      if (!Array.isArray(blocks)) { observe({ type: 'candidate', sessionID: event.sessionID, reason: 'non_text_content', processingMs: Date.now() - started }); return; }
      const next = [];
      for (let index = 0; index < blocks.length; index++) {
        if (index > 0) blockStarted = Date.now();
        const block = blocks[index];
        if (block?.type !== 'text' || typeof block.text !== 'string') { next.push(block); continue; }
        if (block.text.includes(marker)) { observe({ type: 'candidate', sessionID: event.sessionID, reason: 'already_projected', processingMs: Date.now() - blockStarted }); next.push(block); continue; }
        let excluded;
        if (block.text.length < MIN_CANDIDATE_CHARS) excluded = 'below_minimum';
        else if (Buffer.byteLength(block.text) > 1024 * 1024) excluded = 'input_over_budget';
        else if (Buffer.from(block.text,'utf8').toString('utf8') !== block.text) excluded = 'invalid_unicode';
        if (excluded) { observe({ type:'candidate', sessionID:event.sessionID, reason:excluded, processingMs:Date.now()-blockStarted, originalChars:block.text.length }); next.push(block); continue; }
        const compacted = compactToolText(block.text, kind, { losslessOnly: losslessOnly(event) });
        if (!compacted) { observe({ type: 'candidate', sessionID: event.sessionID, reason: 'no_useful_projection', processingMs: Date.now() - blockStarted, originalChars: block.text.length }); next.push(block); continue; }
        let skipReason = 'store_not_published';
        const text = await save(event, index, block.text, compacted, reason => { skipReason = reason; });
        if (text) {
          observe({ type: 'candidate', sessionID: event.sessionID, reason: 'prepared', processingMs: Date.now() - blockStarted, originalChars: block.text.length, projectedChars: text.length, strategy: compacted.strategy });
        } else observe({ type: 'candidate', sessionID: event.sessionID, reason: skipReason, processingMs: Date.now() - blockStarted, originalChars: block.text.length, strategy: compacted.strategy });
        next.push(text ? { ...block, text } : block);
      }
      event.result = { ...event.result, content: typeof content === 'string' ? next[0].text : next };
    } catch { observe({ type: 'candidate', sessionID: event.sessionID, reason: 'processing_failed', processingMs: Date.now() - blockStarted }); /* Optional optimization fails open to the original result, not to provider fallback. */ }
  });
  return () => { controller.abort(); roots.clear(); };
}
