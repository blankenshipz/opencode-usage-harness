// Best-effort, metadata-only observations for local context compression.
// This file intentionally never persists tool input, output, paths, prompts, or
// content digests. Diagnostics must not affect the compression result.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { statePath } from './paths.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
// A file swapped in after the lstat below is not followed if it is a link, and does not block if it is a FIFO.
const APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const MAX_PENDING = 256;
const MAX_COUNT = 4096;
// After this many consecutive failed writes, events are dropped for a while before trying again.
const MAX_FAILURES = 3;
const RETRY_MS = 60 * 1000;

export function createCompressionDiagnostics(file = statePath('telemetry/compression-diagnostics.jsonl'), options = {}) {
  const io = options.io ?? fs;
  const now = options.now ?? (() => performance.now()); // Monotonic: a clock change cannot extend a pause.
  let disabled = false; // For good: the target is not a regular file.
  let failures = 0, pausedUntil = -Infinity;
  const paused = () => now() < pausedUntil;
  let pending = 0;
  let tail = Promise.resolve();
  const append = async event => {
    try {
      if (disabled || paused()) return;
      // Construct an allowlisted record instead of serializing the caller's event.
      const record = {
        version: 1,
        type: event.type,
        session_id: event.sessionID,
        created_ms: Date.now(),
      };
      if (typeof event.reason === 'string') record.reason = event.reason;
      if (Number.isSafeInteger(event.processingMs) && event.processingMs >= 0) record.processing_ms = event.processingMs;
      if (Number.isSafeInteger(event.originalChars) && event.originalChars >= 0) record.original_chars = event.originalChars;
      if (Number.isSafeInteger(event.projectedChars) && event.projectedChars >= 0) record.projected_chars = event.projectedChars;
      if (Number.isSafeInteger(event.count) && event.count >= 1 && event.count <= MAX_COUNT) record.count = event.count;
      if (typeof event.strategy === 'string') record.strategy = event.strategy;
      // A tokenizer is deliberately not selected from model/provider metadata.
      record.token_estimate = { status: 'unavailable', reason: 'no-model-specific-tokenizer' };
      await io.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const stat = await io.lstat(file).catch(error => error.code === 'ENOENT' ? undefined : Promise.reject(error));
      if (stat?.isSymbolicLink() || stat?.isFile() === false) { disabled = true; return; }
      const line = `${JSON.stringify(record)}\n`;
      if (stat && (stat.size + Buffer.byteLength(line)) > (options.maxBytes ?? MAX_BYTES)) {
        await io.rename(file, `${file}.1`);
      }
      let handle;
      try { handle = await io.open(file, APPEND_FLAGS, 0o600); }
      catch (error) {
        if (error.code !== 'ELOOP' && error.code !== 'ENXIO') throw error;
        disabled = true; return; // a symlink, or a FIFO without a reader or a socket
      }
      try {
        if (!(await handle.stat()).isFile()) { disabled = true; return; }
        await handle.chmod(0o600);
        await handle.appendFile(line, 'utf8');
      } finally { await handle.close(); }
      failures = 0;
    } catch {
      // The count is kept across a pause, so one more failure right after it pauses again.
      if (++failures >= MAX_FAILURES) pausedUntil = now() + (options.retryMs ?? RETRY_MS);
    } finally { pending--; }
  };
  return { flush: () => tail, record: event => {
    if (disabled || paused() || pending >= (options.maxPending ?? MAX_PENDING)) return;
    pending++;
    tail = tail.then(() => append(event), () => append(event));
  } };
}
