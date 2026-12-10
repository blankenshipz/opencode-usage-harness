// dec10 item 7 (b1 H3): compaction prompt-cache statistics (observer only).
//
// Native compaction (OpenCode runtime) builds its own summary request: the compaction agent's
// system prompt, no tools, and the session history. Its prefix therefore differs from the
// session's cached system+tools prefix and is written fresh (live data: ~76k cache_write per
// compaction, then a second full rewrite on the first step after it). The harness does not change
// that request (see docs/CONTEXT-COMPRESSION.md, "Compaction and the prompt cache"); it logs what
// each compaction costs so the effect of a runtime fix can be measured:
//   compaction_cache phase=request   at the `compaction` hook: estimated tokens, message count
//   compaction_cache phase=step      the next two completed steps of that session: agent, input,
//                                    cacheRead, cacheWrite, output, hitRate
// Rows go to token-saving.jsonl. Bounded state; never affects a request.
import { estimateTokens } from './observation-masking.mjs';
import { logTokenSaving } from './token-saving.mjs';

export const STEPS_AFTER_COMPACTION = 2;
const MAX_TRACKED = 512;
const n = v => Number.isFinite(v) && v >= 0 ? v : 0;

export function stepCacheStats(tokens) {
  const cache = tokens?.cache && typeof tokens.cache === 'object' ? tokens.cache : {};
  const input = n(tokens?.input), cacheRead = n(cache.read ?? tokens?.cache_read), cacheWrite = n(cache.write ?? tokens?.cache_write), output = n(tokens?.output);
  const prompt = input + cacheRead + cacheWrite;
  return { input, cacheRead, cacheWrite, output, hitRate: prompt ? Math.round((cacheRead / prompt) * 1000) / 1000 : null };
}

export function createCompactionCacheStats({ log = logTokenSaving, now = Date.now } = {}) {
  const pending = new Map(); // sessionID -> {at, remaining, sequence}
  const agents = new Map();  // `${sessionID}\0${messageID}` -> agent
  const bound = (map, key, value) => { map.delete(key); if (map.size >= MAX_TRACKED) map.delete(map.keys().next().value); map.set(key, value); };
  return {
    compaction(event) {
      if (typeof event?.sessionID !== 'string') return;
      bound(pending, event.sessionID, { at: now(), remaining: STEPS_AFTER_COMPACTION, sequence: 0 });
      let estimatedTokens = null;
      try { estimatedTokens = estimateTokens({ system: event.system, messages: event.messages }); } catch {}
      log({ event: 'compaction_cache', phase: 'request', session: event.sessionID, agent: event.agent ?? null, estimatedTokens,
        messages: Array.isArray(event.messages) ? event.messages.length : null, systemParts: Array.isArray(event.system) ? event.system.length : null });
    },
    observe(event) {
      const data = event?.data ?? {};
      if (typeof data.sessionID !== 'string') return;
      if (event.type === 'session.step.started' && pending.has(data.sessionID)) {
        bound(agents, `${data.sessionID}\0${data.assistantMessageID}`, typeof data.agent === 'string' ? data.agent : null);
        return;
      }
      if (event.type === 'session.deleted') { pending.delete(data.sessionID); return; }
      if (event.type !== 'session.step.ended') return;
      const state = pending.get(data.sessionID);
      if (!state) return;
      state.sequence++; state.remaining--;
      if (state.remaining <= 0) pending.delete(data.sessionID);
      const key = `${data.sessionID}\0${data.assistantMessageID}`, agent = agents.get(key) ?? null; agents.delete(key);
      log({ event: 'compaction_cache', phase: 'step', session: data.sessionID, sequence: state.sequence, agent,
        msSinceCompaction: Math.max(0, now() - state.at), ...stepCacheStats(data.tokens) });
    },
  };
}

export async function installCompactionCacheStats(ctx, options = {}) {
  if (typeof ctx?.session?.hook !== 'function') return () => {};
  const stats = createCompactionCacheStats(options);
  let stopped = false;
  await ctx.session.hook('compaction', event => { if (!stopped) try { stats.compaction(event); } catch {} });
  const controller = new AbortController();
  if (typeof ctx.event?.subscribe === 'function') void (async () => {
    try { for await (const event of ctx.event.subscribe({ signal: controller.signal })) { if (stopped) break; try { stats.observe(event); } catch {} } }
    catch { /* observer only */ }
  })();
  return () => { stopped = true; controller.abort(); };
}
