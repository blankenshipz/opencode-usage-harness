// r20 item 4: trailing burn-rate guard for weekly (>= 7 day) quota windows.
// Records used_percent samples per window (provider + scope + duration + kind/name labels) as quota snapshots are
// seen and reports "ahead" when the trailing burn over the last ~3h exceeds the sustainable rate
// to the reset ((100 - used) / hours left). quotaPace folds this into its existing "ahead"
// pace, which drives the existing pace demotion. Observer only: it never blocks a dispatch.
import { statePath } from './paths.mjs';
import { TRAIL_MS, MAX_WINDOWS, MAX_SAMPLES, MAX_FUTURE_MS, mergeBurnEntries, readBurnSamples, writeBurnSamples } from './burn-sample-store.mjs';

const WEEK_MINUTES = 10080;
const MIN_SPAN_MS = 30 * 60_000;
// Calls can come seconds apart (every routed dispatch reads the pace). Samples are stored at most every
// MIN_GAP_MS, so MAX_SAMPLES always covers the whole trail (3 h / 2 min = 90) and a busy period cannot
// shrink the list below MIN_SPAN_MS. The rate always uses the current used_percent.
const MIN_GAP_MS = 2 * 60_000;
// dec10 (a3 H1): the provider's resets_at jitters by up to a second per fetch, so the key is the
// window identity (provider + scope + duration), not the exact reset. The list remembers the
// reset it belongs to; a reset that moves by more than RESET_TOLERANCE_MS is a new window and
// starts a fresh list.
// 0.4.13 (Fable 0.4.12 M1): the identity also carries the window's kind, name, bucket and model
// labels, so two weekly windows of one provider with the same scope and duration (several Codex
// buckets, a second Anthropic account-scope weekly limit) keep separate sample lists.
// Anthropic weekly windows also carry a source built from the limit entry's own labels
// (provider-quota.mjs), never its array position.
// 0.4.15 (Fable 0.4.14 L4): windows whose labels are all equal share a windowKey and are told apart by
// their reset (within the tolerance), so neither their order nor one of them missing from a poll mixes
// or drops samples.
export const RESET_TOLERANCE_MS = 3600_000;
// The saved samples carry no account identity. A first reading after a restart that is further above the
// last saved sample than this allows (5%/h is about 8 times the sustainable weekly rate) is taken as
// another account's, and the restored samples are dropped.
export const RESTORED_JUMP_BASE = 2, RESTORED_JUMP_PER_HOUR = 5;
// windowKey + '\0' + n -> {key, resets, list: [{at, used}], restored?}. `restored` marks an entry loaded
// from disk and not yet compared with a new reading; it is never saved.
const samples = new Map();

// Persistence of the default store. Every process loads the saved samples on first use; only one that
// called enableBurnPersistence() (the plugin runtime's quota sampler) writes them, so the gate CLI stays
// read-only. Two processes writing the same window are last-writer-wins: a lost sample is harmless here.
const sampleFile = statePath('burn-pacing', 'samples.json');
let loaded = false, persist = false, saveAt; // saveAt: time of the newest unsaved sample
const persistenceOff = () => process.env.HARNESS_BURN_PERSIST === 'off';
export function enableBurnPersistence() { persist = true; }

function load(now) {
  loaded = true;
  if (persistenceOff()) return;
  readBurnSamples(sampleFile, now).forEach((entry, n) => samples.set(`${entry.key}\0${n}`, { ...entry, restored: true }));
}

// One write per tick, however many windows a poll sampled.
function scheduleSave(now) {
  if (!persist || persistenceOff()) return;
  const scheduled = saveAt !== undefined;
  saveAt = Math.max(saveAt ?? now, now);
  if (scheduled) return;
  queueMicrotask(() => {
    const now = saveAt;
    if (now === undefined) return;
    saveAt = undefined;
    writeBurnSamples(sampleFile, mergeBurnEntries([...samples.values()], readBurnSamples(sampleFile, now), now));
  });
}

const ms = value => typeof value === 'number' ? (value > 1e12 ? value : value * 1000) : Date.parse(value);

const label = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
export function windowKey(provider, window) {
  return [provider, window?.scope, window?.duration_minutes, window?.kind, window?.bucket, window?.name, window?.model, window?.model_family, window?.source].map(label).join('\0');
}

// The sample list of this window among those sharing its key. Two windows of one poll (same `now`) with
// different usage are never the same window, even when their resets are close. Two equal-label windows
// with exactly equal usage (both at 0% after a reset) share a list until they diverge; one of them then
// starts a new list and is unknown for MIN_SPAN_MS.
function findEntry(store, key, { used, resets, duration, now }) {
  let best, distance = Infinity;
  for (const [id, entry] of store) {
    if (entry.key !== key) continue;
    // Over, or a full window older than this one, so the two cannot be open at the same time.
    if (entry.resets <= now || resets - entry.resets >= duration * 60_000 - RESET_TOLERANCE_MS) { store.delete(id); continue; }
    const last = entry.list.at(-1), apart = Math.abs(last.used - used);
    // Every sample is outside the trail: nothing left to use (e.g. orphaned by a shifted reset).
    if (last.at < now - TRAIL_MS) { store.delete(id); continue; }
    if (Math.abs(resets - entry.resets) > RESET_TOLERANCE_MS || (last.at === now && apart > 1e-9)) continue;
    if (apart < distance) { best = entry; distance = apart; }
  }
  return best;
}

// Makes room for one entry: drops all expired entries, else the least recently sampled one.
function evict(store, now) {
  let oldest, oldestAt = Infinity;
  for (const [id, entry] of store) {
    const { at } = entry.list.at(-1);
    if (at < now - TRAIL_MS) store.delete(id);
    else if (at < oldestAt) { oldest = id; oldestAt = at; }
  }
  if (store.size >= MAX_WINDOWS) store.delete(oldest);
}

export function windowBurn(provider, window, now = Date.now(), store = samples) {
  const used = window?.used_percent, duration = window?.duration_minutes, resets = ms(window?.resets_at);
  if (!Number.isFinite(used) || !Number.isFinite(duration) || duration < WEEK_MINUTES || !Number.isFinite(resets) || resets <= now) return undefined;
  if (store === samples && !loaded) load(now);
  const key = windowKey(provider, window);
  let entry = findEntry(store, key, { used, resets, duration, now });
  if (!entry) {
    if (store.size >= MAX_WINDOWS) evict(store, now);
    let n = 0;
    while (store.has(`${key}\0${n}`)) n++;
    entry = { key, resets, list: [] }; store.set(`${key}\0${n}`, entry);
  }
  entry.resets = resets;
  const list = entry.list;
  if (entry.restored) {
    entry.restored = false;
    const last = list.at(-1), gapHours = Math.max(0, now - last.at) / 3600_000;
    if (used - last.used > RESTORED_JUMP_BASE + RESTORED_JUMP_PER_HOUR * gapHours) list.length = 0;
  }
  // The clock stepped back: every stored time is from the old clock, so the span and the rate would be wrong.
  if (list.length && list.at(-1).at > now + MAX_FUTURE_MS) list.length = 0;
  // A sample that goes backwards (used dropped by more than rounding) means a reset happened.
  if (list.length && used < list.at(-1).used - 1) list.length = 0;
  if (!list.length || now - list.at(-1).at >= MIN_GAP_MS) {
    list.push({ at: now, used });
    if (store === samples) scheduleSave(now);
  }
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
// Forgets the in-memory samples. `reload` makes the next call read the saved file again, as a restart does.
export function resetBurnSamples({ reload = false } = {}) {
  samples.clear();
  saveAt = undefined;
  loaded = !reload;
}
