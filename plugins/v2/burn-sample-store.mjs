// Disk copy of the weekly burn samples (burn-pacing.mjs), so a restarted process keeps the trailing
// burn guard instead of waiting 30 minutes for new samples. Best effort: a reader that finds anything
// unexpected returns no entries, a writer that fails leaves the previous file, and neither throws.
// The file holds window labels, timestamps and used percentages only, no account or credential data.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TRAIL_MS = 3 * 3600_000, MAX_WINDOWS = 64, MAX_SAMPLES = 96;
const VERSION = 1, MAX_BYTES = 512 * 1024, MAX_KEY_LENGTH = 512, MAX_FUTURE_MS = 5000, STALE_TEMP_MS = 10 * 60_000;

const ownedByUs = stat => typeof process.getuid !== 'function' || stat.uid === process.getuid();
const lastAt = entry => entry.list.at(-1).at;

function sanitizeEntry(entry, now) {
  if (typeof entry?.key !== 'string' || entry.key.length > MAX_KEY_LENGTH) return undefined;
  if (!Number.isFinite(entry.resets) || entry.resets <= now || !Array.isArray(entry.list)) return undefined;
  const list = entry.list
    .filter(s => Number.isFinite(s?.at) && s.at >= now - TRAIL_MS && s.at <= now + MAX_FUTURE_MS
      && Number.isFinite(s.used) && s.used >= 0 && s.used <= 100)
    .map(({ at, used }) => ({ at, used }))
    .sort((a, b) => a.at - b.at);
  // A drop by more than rounding is a reset (same rule as windowBurn): only what follows it counts.
  const start = list.findLastIndex((s, i) => i > 0 && s.used < list[i - 1].used - 1);
  const kept = list.slice(Math.max(0, start)).slice(-MAX_SAMPLES);
  return kept.length ? { key: entry.key, resets: entry.resets, list: kept } : undefined;
}

// Valid entries only, most recently sampled first, at most MAX_WINDOWS.
export function sanitizeBurnEntries(entries, now = Date.now()) {
  if (!Array.isArray(entries)) return [];
  return entries.map(entry => sanitizeEntry(entry, now)).filter(Boolean)
    .sort((a, b) => lastAt(b) - lastAt(a)).slice(0, MAX_WINDOWS);
}

// This process's entries, then disk entries for windows it has not seen (another process may have).
export function mergeBurnEntries(own, disk, now = Date.now()) {
  const mine = sanitizeBurnEntries(own, now), keys = new Set(mine.map(entry => entry.key));
  return [...mine, ...sanitizeBurnEntries(disk, now).filter(entry => !keys.has(entry.key))].slice(0, MAX_WINDOWS);
}

export function readBurnSamples(file, now = Date.now()) {
  let fd;
  try {
    // O_NONBLOCK: opening a FIFO planted at this path must not hang the caller.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !ownedByUs(stat) || (stat.mode & 0o077) !== 0 || stat.size > MAX_BYTES) return [];
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    return value?.version === VERSION ? sanitizeBurnEntries(value.entries, now) : [];
  } catch { return []; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* best effort */ } }
}

// Removes temporary files a crashed writer left behind. The age limit spares another writer's live one.
function removeStaleTemps(directory, base) {
  const pattern = new RegExp(`^\\.${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.\\d+\\.[0-9a-f-]{36}\\.tmp$`);
  for (const name of fs.readdirSync(directory)) {
    if (!pattern.test(name)) continue;
    const target = path.join(directory, name);
    try { if (fs.lstatSync(target).mtimeMs < Date.now() - STALE_TEMP_MS) fs.unlinkSync(target); } catch { /* best effort */ }
  }
}

export function writeBurnSamples(file, entries) {
  let temporary;
  try {
    const directory = path.dirname(file);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || !ownedByUs(stat)) return;
    if (stat.mode & 0o077) fs.chmodSync(directory, 0o700);
    const name = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    const fd = fs.openSync(name, 'wx', 0o600);
    temporary = name;
    try { fs.writeFileSync(fd, JSON.stringify({ version: VERSION, entries })); }
    finally { fs.closeSync(fd); }
    fs.renameSync(name, file); // replaces a symlink itself, never its target
    temporary = undefined;
    removeStaleTemps(directory, path.basename(file));
  } catch { /* best effort */ }
  finally { if (temporary) try { fs.unlinkSync(temporary); } catch { /* best effort */ } }
}
