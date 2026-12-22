// r20 item 4: trailing burn-rate guard for weekly (>= 7 day) quota windows.
// Records used_percent samples per window (provider + scope + duration + kind/name labels) as quota snapshots are
// seen and reports "ahead" when the trailing burn over the last ~3h exceeds the sustainable rate
// to the reset ((100 - used) / hours left). quotaPace folds this into its existing "ahead"
// pace, which drives the existing pace demotion. Observer only: it never blocks a dispatch.
const WEEK_MINUTES = 10080;
const TRAIL_MS = 3 * 3600_000, MIN_SPAN_MS = 30 * 60_000, MAX_WINDOWS = 64, MAX_SAMPLES = 64;
// dec10 (a3 H1): the provider's resets_at jitters by up to a second per fetch, so the key is the
// window identity (provider + scope + duration), not the exact reset. The list remembers the
// reset it belongs to; a reset that moves by more than RESET_TOLERANCE_MS is a new window and
// starts a fresh list.
// 0.4.13 (Fable 0.4.12 M1): the identity also carries the window's kind, name, bucket and model
// labels, so two weekly windows of one provider with the same scope and duration (several Codex
// buckets, a second Anthropic account-scope weekly limit) keep separate sample lists.
// Anthropic weekly windows also carry a source ("seven_day" or "limit:<index>"), which separates
// two windows whose labels are all equal.
export const RESET_TOLERANCE_MS = 3600_000;
const samples = new Map(); // windowKey -> {resets, list: [{at, used}]}

const ms = value => typeof value === 'number' ? (value > 1e12 ? value : value * 1000) : Date.parse(value);

const label = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
export function windowKey(provider, window) {
  return [provider, window?.scope, window?.duration_minutes, window?.kind, window?.bucket, window?.name, window?.model, window?.model_family, window?.source].map(label).join('\0');
}

export function windowBurn(provider, window, now = Date.now(), store = samples) {
  const used = window?.used_percent, duration = window?.duration_minutes, resets = ms(window?.resets_at);
  if (!Number.isFinite(used) || !Number.isFinite(duration) || duration < WEEK_MINUTES || !Number.isFinite(resets) || resets <= now) return undefined;
  const key = windowKey(provider, window);
  let entry = store.get(key);
  if (!entry || !Array.isArray(entry.list) || Math.abs(resets - entry.resets) > RESET_TOLERANCE_MS) {
    if (!entry && store.size >= MAX_WINDOWS) store.delete(store.keys().next().value);
    entry = { resets, list: [] }; store.set(key, entry);
  }
  entry.resets = resets;
  const list = entry.list;
  // A sample that goes backwards (used dropped by more than rounding) means a reset happened.
  if (list.length && used < list.at(-1).used - 1) list.length = 0;
  if (!list.length || list.at(-1).at < now) list.push({ at: now, used });
  while (list.length && (list[0].at < now - TRAIL_MS || list.length > MAX_SAMPLES)) list.shift();
  const first = list[0], span = now - first.at;
  if (list.length < 2 || span < MIN_SPAN_MS) return undefined;
  const ratePerHour = Math.max(0, used - first.used) / (span / 3600_000);
  const sustainablePerHour = Math.max(0, 100 - used) / ((resets - now) / 3600_000);
  return { ratePerHour, sustainablePerHour, ahead: ratePerHour > sustainablePerHour };
}

export function burnAhead(provider, windows, now = Date.now(), store = samples) {
  let ahead = false;
  for (const window of windows ?? []) if (windowBurn(provider, window, now, store)?.ahead) ahead = true;
  return ahead;
}
export const resetBurnSamples = () => samples.clear();
