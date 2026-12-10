// dec10 (a3 M5): one size-capped JSONL append for harness telemetry.
//
// Before appending, a file whose size plus the new bytes would pass `maxBytes`
// (default 8 MiB, HARNESS_TELEMETRY_MAX_BYTES overrides) is renamed to `<file>.1`
// (replacing an older `.1`), so each stream keeps at most two files. New files
// are created 0600 in a 0700 directory; an existing file is chmod-ed to 0600.
// Rotation is best effort: a concurrent writer may rotate first, which only
// moves the cut point. Callers keep their own error handling (telemetry must
// never affect inference), so these helpers throw on append failure.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const TELEMETRY_MAX_BYTES = 8 * 1024 * 1024;
export function telemetryMaxBytes(env = process.env, fallback = TELEMETRY_MAX_BYTES) {
  const raw = env?.HARNESS_TELEMETRY_MAX_BYTES;
  if (typeof raw === 'string' && /^\d{4,12}$/.test(raw.trim())) return Number(raw.trim());
  return fallback;
}
const textOf = value => typeof value === 'string' ? value : (Array.isArray(value) ? value : [value]).map(item => JSON.stringify(item)).join('\n') + '\n';

// Synchronous variant (requests, quota-throttle, permission-park writers).
export function appendTelemetrySync(file, value, { maxBytes = telemetryMaxBytes(), io = fs } = {}) {
  const text = textOf(value);
  io.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let size = 0;
  try { size = io.statSync(file).size; } catch { /* absent */ }
  if (size > 0 && size + Buffer.byteLength(text) > maxBytes) {
    try { io.renameSync(file, `${file}.1`); size = 0; } catch { /* another writer rotated first */ }
  }
  io.appendFileSync(file, text, { mode: 0o600 });
  if (size > 0) { try { io.chmodSync(file, 0o600); } catch { /* best effort */ } }
}

// Asynchronous variant (execution-timing, task-outcomes). `io` is a fs/promises-like object;
// an injected io without stat/rename appends without rotation.
export async function appendTelemetry(file, value, { maxBytes = telemetryMaxBytes(), io = fsp } = {}) {
  const text = textOf(value);
  await io.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  let size = 0;
  if (typeof io.stat === 'function') { try { size = (await io.stat(file)).size; } catch { /* absent */ } }
  if (size > 0 && size + Buffer.byteLength(text) > maxBytes && typeof io.rename === 'function') {
    try { await io.rename(file, `${file}.1`); size = 0; } catch { /* another writer rotated first */ }
  }
  await io.appendFile(file, text, { mode: 0o600 });
  if (typeof io.chmod === 'function') { try { await io.chmod(file, 0o600); } catch { /* best effort */ } }
}
