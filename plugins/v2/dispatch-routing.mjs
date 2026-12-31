import { readFileSync } from 'node:fs';
import { burnAhead } from './burn-pacing.mjs';
import path from 'node:path';
import { managedConfigRoot } from './paths.mjs';
import { readProviderQuotas, catalogProviders } from './provider-quota.mjs';
import { readAnthropicFinancialPolicy } from './anthropic-financial-policy.mjs';
import { readSelectedClaudeUsage } from './anthropic-subscription.mjs';
import { canonicalHarnessRole, harnessRoleIDs } from './agent-mode.mjs';
import { loadTokenSavingConfig, logTokenSaving, parentTtlBreaker } from './token-saving.mjs';

export const TASK_TYPES = Object.freeze(['general','exploration','mechanical','implementation','debugging','architecture','testing','review']);
const TASK_TYPE_SET = new Set(TASK_TYPES);
const POLICY_KEYS = new Set(['version','enabled','reservePercent','roles','profiles']);
const CANDIDATE_KEYS = new Set(['ref','profile','enabled','requiresScopedQuota','taskFit']);
function policyError() { return Object.assign(new Error('ROUTING_POLICY_INVALID: routing policy is invalid'), { code: 'ROUTING_POLICY_INVALID' }); }
function taskFitError() { return Object.assign(new Error('ROUTING_TASK_FIT_UNAVAILABLE: no supported-preferred candidate is available for this task'), { code: 'ROUTING_TASK_FIT_UNAVAILABLE' }); }
function scopeQuotaError() { return Object.assign(new Error('ROUTING_QUOTA_SCOPE_UNAVAILABLE: scoped quota is ambiguous or unavailable for the configured route'), { code: 'ROUTING_QUOTA_SCOPE_UNAVAILABLE' }); }
function reviewFamilyError() { return Object.assign(new Error('ROUTING_REVIEW_FAMILY_UNAVAILABLE: a required cross-family review has no eligible different-family route'), { code: 'ROUTING_REVIEW_FAMILY_UNAVAILABLE' }); }
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
export function validateTaskFitPolicy(policy) {
  if (!isRecord(policy)) throw policyError();
  if (Object.keys(policy).some(key => !POLICY_KEYS.has(key)) || policy.version !== 1
    || (policy.enabled !== undefined && typeof policy.enabled !== 'boolean')
    || (policy.reservePercent !== undefined && (!Number.isFinite(policy.reservePercent) || policy.reservePercent < 0 || policy.reservePercent > 10))
    || !isRecord(policy.roles)
    || (policy.profiles !== undefined && !isRecord(policy.profiles))) throw policyError();
  if (policy.profiles && Object.entries(policy.profiles).some(([name, profile]) => !/^[A-Za-z0-9._-]+$/.test(name) || !isRecord(profile))) throw policyError();
  for (const [role, candidates] of Object.entries(policy.roles)) {
    // Policies may use a configured canonical role or its visible harness-
    // alias, both of which are explicit runtime identities.
    if (canonicalHarnessRole(role) === undefined) throw policyError();
    if (!Array.isArray(candidates)) throw policyError();
    for (const candidate of candidates) {
      if (!isRecord(candidate) || Object.keys(candidate).some(key => !CANDIDATE_KEYS.has(key))
        || typeof candidate.ref!=='string' || !/^(openai|anthropic)\/[A-Za-z0-9._-]+#[A-Za-z0-9_-]+$/.test(candidate.ref)
        || (candidate.enabled !== undefined && typeof candidate.enabled !== 'boolean')
        || (candidate.requiresScopedQuota !== undefined && typeof candidate.requiresScopedQuota !== 'boolean')
        || (candidate.profile !== undefined && (typeof candidate.profile !== 'string' || !/^[A-Za-z0-9._-]+$/.test(candidate.profile)
          || (policy.profiles !== undefined && !Object.hasOwn(policy.profiles, candidate.profile)))) ) throw policyError();
      if (candidate.taskFit === undefined) continue;
      if (!isRecord(candidate.taskFit)) throw policyError();
      for (const [taskType, rule] of Object.entries(candidate.taskFit)) {
        if (!TASK_TYPE_SET.has(taskType) || !isRecord(rule)
          || !['preferred','acceptable'].includes(rule.band)
          || !['provisional','supported'].includes(rule.evidence_status)
          || Object.keys(rule).some(key=>!['band','evidence_status','evidence_ref'].includes(key))) throw policyError();
        if (rule.evidence_ref !== undefined && (typeof rule.evidence_ref !== 'string' || !rule.evidence_ref.trim() || rule.evidence_ref.length > 240 || /[\r\n\0]/.test(rule.evidence_ref))) throw policyError();
        if (rule.band === 'preferred' && rule.evidence_status === 'supported' && rule.evidence_ref === undefined) throw policyError();
      }
    }
  }
  return policy;
}
export function taskTypeFor(input) {
  if (input?.routing?.taskType !== undefined) return TASK_TYPE_SET.has(input.routing.taskType) ? input.routing.taskType : 'general';
  const role = canonicalHarnessRole(input?.agent) ?? input?.agent;
  return ({ scout:'exploration', 'quick-builder':'mechanical', builder:'implementation', 'builder-high':'implementation', 'deep-debugger':'debugging', 'deep-debugger-high':'debugging', architect:'architecture', reviewer:'review', verifier:'testing' })[role] ?? 'general';
}
function candidateFit(candidate, taskType) {
  const rule = candidate?.taskFit?.[taskType];
  const preferred = rule?.band === 'preferred' && rule?.evidence_status === 'supported' && typeof rule?.evidence_ref === 'string' && rule.evidence_ref.trim().length > 0;
  return { band: preferred ? 'preferred' : 'acceptable', evidenceStatus: preferred ? 'supported' : (rule?.evidence_status === 'supported' ? 'supported' : 'provisional'), reason: preferred ? 'supported_preferred' : 'acceptable_or_provisional' };
}
function storedTaskFit(value) {
  if (!isRecord(value) || !TASK_TYPE_SET.has(value.taskType) || !['preferred','acceptable'].includes(value.band)
    || !['provisional','supported'].includes(value.evidenceStatus)
    || !['supported_preferred','acceptable_or_provisional','continuation_affinity','no_supported_preference'].includes(value.reason)) return undefined;
  return {taskType:value.taskType,band:value.band,evidenceStatus:value.evidenceStatus,reason:value.reason};
}
function taskFitContext({ input, policy }) {
  if (policy?.version !== 1 || policy?.enabled !== true) return {taskType:taskTypeFor(input),supportedPreferred:[],strict:false};
  const role=canonicalHarnessRole(input.agent) ?? input.agent;
  const candidates=policy?.roles?.[input.agent] ?? policy?.roles?.[role];
  const taskType=taskTypeFor(input);
  const supportedPreferred=Array.isArray(candidates) ? candidates.filter(c=>isRecord(c) && c.enabled!==false && modelReference(c.ref) && candidateFit(c,taskType).band==='preferred').map(c=>c.ref) : [];
  const strict=Boolean(input.routing && (input.routing.complexity==='complex' || input.routing.risk==='high') && supportedPreferred.length);
  return {taskType,supportedPreferred,strict};
}
function selectedTaskFit({ input, policy, ref }) {
  const role=canonicalHarnessRole(input.agent) ?? input.agent;
  const candidates=policy?.roles?.[input.agent] ?? policy?.roles?.[role];
  const candidate=Array.isArray(candidates) && candidates.find(c=>isRecord(c) && c.enabled!==false && c.ref===ref);
  if (!candidate) return undefined;
  const fit=candidateFit(candidate,taskTypeFor(input));
  return {taskType:taskTypeFor(input),band:fit.band,evidenceStatus:fit.evidenceStatus,reason:fit.reason};
}

export function readRoutingPolicy({ readFile = readFileSync, policyPath = path.join(managedConfigRoot, 'routing-policy.json') } = {}) {
  try {
    return validateTaskFitPolicy(JSON.parse(readFile(policyPath, 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    if (error?.code === 'ROUTING_POLICY_INVALID') throw error;
    throw policyError();
  }
}

export async function readRoutingQuota(ctx, { readPolicy=readRoutingPolicy, readQuota=readProviderQuotas,
  readAnthropicPolicy=readAnthropicFinancialPolicy } = {}) {
  const policy=readPolicy();
  let catalog;
  try { catalog = ctx ? (await ctx.model.list()).data : undefined; } catch {}
  // A local Anthropic opt-in file cannot make an OpenAI-only dispatcher fail.
  // For a dual catalog an invalid file is safe routing evidence: it withholds
  // the credit exception while preserving a healthy OpenAI candidate. The
  // Anthropic request guard still reads it directly and fails closed.
  let anthropicFinancialPolicy={mode:'subscription_only'};
  if (Array.isArray(catalog) && catalog.some(model=>model?.providerID==='anthropic')) {
    try { anthropicFinancialPolicy=readAnthropicPolicy(); }
    catch { anthropicFinancialPolicy={mode:'invalid'}; }
  }
  let quota;
  try { quota = await readQuota({ providers: catalogProviders(catalog), readClaude: () => readSelectedClaudeUsage(ctx) }); }
  catch { quota={version:1,checked_at:new Date().toISOString(),pools:{}}; }
  return { ...quota, routingPolicy: policy, anthropicFinancialPolicy, catalog };
}
export function modelReference(ref) {
  if (typeof ref === 'string') return /^[\w.-]+\/[\w./-]+(?:#[\w.-]+)?$/.test(ref) ? ref : undefined;
  if (!ref || typeof ref !== 'object') return;
  return modelReference(`${ref.providerID}/${ref.id}${ref.variant ? '#'+ref.variant : ''}`);
}
function modelParts(ref) {
  const normalized=modelReference(ref);
  const match=normalized?.match(/^([^/]+)\/([^#]+)#([^#]+)$/);
  return match ? {ref:normalized,providerID:match[1],id:match[2],variant:match[3]} : undefined;
}
function catalogHasVariant(catalog, { providerID, id, variant }) {
  return Array.isArray(catalog) && catalog.some(model => model?.providerID===providerID && model?.id===id
    && Array.isArray(model.variants) && model.variants.some(item => (typeof item==='string' ? item : item?.id)===variant));
}
function continuationEffortDecision({ input, record, child, selected, override, catalog, hasActiveDescendant=false }) {
  if (input.continuationEffort !== 'reassess') return undefined;
  const base={requested:'reassess',prior:selected,provenance:'explicit_safe_checkpoint_request'};
  if (input.model !== undefined || override) return {...base,applied:false,selected:override ?? selected,reason:'explicit_or_manual_model_override'};
  if (child?.active || hasActiveDescendant || record?.state!=='completed') return {...base,applied:false,selected,reason:'not_completed_idle_boundary'};
  if (input.routing?.reviewIndependence==='required' || record?.routing?.reviewProvenance)
    return {...base,applied:false,selected,reason:'required_review_affinity'};
  const role=canonicalHarnessRole(input.agent) ?? input.agent;
  if (role!=='builder' || input.operation!=='implement' || input.routing?.risk!=='normal' || input.routing?.complexity==='complex')
    return {...base,applied:false,selected,reason:'not_ordinary_implementation'};
  const parts=modelParts(selected);
  if (!parts || parts.variant!=='high') return {...base,applied:false,selected,reason:'selected_effort_not_high'};
  const medium={...parts,variant:'medium',ref:`${parts.providerID}/${parts.id}#medium`};
  if (!catalogHasVariant(catalog,medium)) return {...base,applied:false,selected,reason:'medium_variant_unavailable'};
  return {...base,applied:true,selected:medium.ref,reason:'same_model_medium_supported',catalog:'current_model_catalog'};
}
const tsMs=v=>typeof v==='number' ? (v>1e12 ? v : v*1000) : Date.parse(v);
// Projected used percent at reset: explicit burn rate, else the window-to-date
// average (derived from used_percent and pace_delta = used - expected elapsed).
export function projectedAtReset(w, now=Date.now()) {
  const used=Number.isFinite(w?.used_percent) ? w.used_percent : Number.isFinite(w?.remaining_percent) ? 100-w.remaining_percent : undefined;
  if (!Number.isFinite(used)) return undefined;
  const reset=tsMs(w.resets_at);
  if (Number.isFinite(w.burn_rate_per_hour) && Number.isFinite(reset) && reset>now) return used+w.burn_rate_per_hour*(reset-now)/3600_000;
  if (!Number.isFinite(w.pace_delta)) return undefined;
  const elapsed=used-w.pace_delta;
  if (!(elapsed>0)) return used>0 ? Infinity : used;
  return used*100/elapsed;
}
// Below this elapsed share of a window the window-to-date average is noise (1% used 2 minutes into a
// 5-hour window projects to 150%), so quotaPace falls back to pace_delta > 10.
export const MIN_ELAPSED_PERCENT_FOR_PROJECTION=5;
export function quotaPace(quota, now=Date.now(), provider='openai') {
  const checked=Date.parse(quota?.pools ? quota.pools[provider]?.checked_at : quota?.checked_at);
  if (!Number.isFinite(checked) || now-checked>120000 || checked>now+5000) return 'unknown';
  const windows=(quota.pools ? quota.pools[provider]?.windows?.filter(w=>w.scope==='account')??[] : provider==='openai' ? (quota.buckets??[]).flatMap(b=>(b.windows??[]).map(w=>typeof b?.name==='string' && w && typeof w==='object' ? {...w,bucket:b.name} : w)) : []).filter(w=>Number.isFinite(w.pace_delta));
  if (!windows.length) return 'unknown';
  // r20 item 4: a trailing weekly burn above the sustainable rate to reset also counts as ahead.
  if (burnAhead(provider,windows,now)) return 'ahead';
  // parity 4.11: "ahead" means a window is projected over 100% at its reset, not pace_delta > 10.
  // Early in a window without a provider burn rate the projection is skipped (see the constant above).
  const over=w=>{
    const used=Number.isFinite(w.used_percent) ? w.used_percent : 100-w.remaining_percent;
    const early=!Number.isFinite(w.burn_rate_per_hour) && used-w.pace_delta<MIN_ELAPSED_PERCENT_FOR_PROJECTION;
    const p=early ? undefined : projectedAtReset(w,now);
    return p===undefined ? w.pace_delta>10 : p>100;
  };
  if (windows.some(w=>over(w)
    || (w.remaining_percent<=10 && (!Number.isFinite(w.duration_minutes) || w.duration_minutes<10080)))) return 'ahead';
  if (windows.every(w=>w.pace_delta < -10)) return 'behind';
  return 'normal';
}
// 0.4.13 (Fable 0.4.12 M3): a model chosen after selectDispatchModel (the brake's throttle demotion)
// must pass the same admission checks selectDispatchModel applies to its own fallback route:
// a strict task fit admits only supported preferred candidates, and with routing policy v1 enabled
// a scoped quota that is ambiguous, exhausted, locked or past its reset makes the route unusable.
// enforceScopedQuota applies the scoped-quota check without policy v1 or routing metadata too: a
// caller that swaps a working model for this one must not land on an exhausted pool.
// Returns undefined when usable, else the reason.
export function routeUnavailableReason(ref, { input, quota, enforceScopedQuota = false } = {}) {
  const target=modelReference(ref);
  if (!target) return 'invalid_reference';
  const policy=quota?.routingPolicy;
  const fitContext=taskFitContext({input:input ?? {},policy});
  if (fitContext.strict && !fitContext.supportedPreferred.includes(target)) return 'task_fit_strict';
  if ((enforceScopedQuota || (input?.routing && policy?.version===1 && policy.enabled===true))
    && scopedQuotaUnavailable(target,quota,Number.isFinite(policy?.reservePercent) ? policy.reservePercent : 2)) return 'scoped_quota_unavailable';
  return undefined;
}
// Model selection does not grant provider access or bypass the subscription guard.
export const ROUTINE_MECHANICAL_DEMOTION=false;
function selectDispatchModelBase({input,agent,agents,record,child,quota,hasActiveDescendant=false}) {
  const configured=modelReference(agent.model), observed=modelReference(child?.model);
  const explicit=modelReference(input.model);
  const reviewModel=modelReference(input.routing?.reviewProvenance?.model) ?? modelReference(input.routing?.reviewOf);
  const reviewProvider=reviewModel?.split('/')[0];
  const requiredCrossFamily=input.routing?.reviewIndependence==='required';
  const requireIndependent=selected => {
    if (requiredCrossFamily && (!reviewProvider || selected?.split('/')[0]===reviewProvider)) throw reviewFamilyError();
    return selected;
  };
  if (input.model!==undefined && !explicit) throw new Error('task-dispatch: invalid explicit model reference');
  if (input.resetModel!==undefined && typeof input.resetModel!=='boolean') throw new Error('task-dispatch: invalid resetModel');
  let override=input.resetModel ? undefined : record?.modelOverride;
  // Detect a direct UI/manual switch after a known harness selection. Legacy
  // sessions have no provenance; their next dispatch adopts the configured role.
  if (!input.resetModel && observed && record?.routing?.selected && observed!==record.routing.selected) override=observed;
  override=explicit??override;
  const pace=quotaPace(quota,Date.now(),configured?.split('/')[0]);
  // A verified required review keeps its admitted reviewer route through a
  // continuation, including an explicit model that was already admitted.
  if (requiredCrossFamily && record?.routing?.reviewProvenance && record.routing?.selected) {
    const persistedFit=storedTaskFit(record.routing.taskFit);
    const effortDecision=continuationEffortDecision({input,record,child,selected:record.routing.selected,override,catalog:quota?.catalog,hasActiveDescendant});
    return {selected:requireIndependent(record.routing.selected),configured,observed,source:'continuation_affinity',pace,modelOverride:override,...(persistedFit ? {taskFit:persistedFit} : {}),...(effortDecision ? {effortDecision} : {})};
  }
  // A user or observed manual model remains authoritative even at a safe
  // boundary.  Keep the reassessment receipt so the retained effort is auditable.
  if (input.continuationEffort==='reassess' && record?.routing?.selected && override) {
    const effortDecision=continuationEffortDecision({input,record,child,selected:record.routing.selected,override,catalog:quota?.catalog,hasActiveDescendant});
    return {selected:requireIndependent(override),configured,observed,source:'explicit_override',pace,modelOverride:override,...(effortDecision ? {effortDecision} : {})};
  }
  let selected=override??configured, source=override?'explicit_override':'configured_role';
  // Never reinterpret an admitted generation or change its provider on retry.
  if (!override && record?.routing?.selected) {
    const persistedFit=storedTaskFit(record.routing.taskFit);
    const effortDecision=continuationEffortDecision({input,record,child,selected:record.routing.selected,override,catalog:quota?.catalog,hasActiveDescendant});
    const selected=effortDecision?.selected ?? record.routing.selected;
    return {selected:requireIndependent(selected),configured,observed,source:effortDecision?.applied?'safe_checkpoint_effort':'continuation_affinity',pace,modelOverride:override,...(persistedFit ? {taskFit:persistedFit} : {}),...(effortDecision ? {effortDecision} : {})};
  }
  // Required independence is an admission constraint, rather than a diversity
  // preference.  It may only use a currently eligible policy candidate; a
  // configured role or override must not silently bypass an unhealthy peer.
  if (requiredCrossFamily) {
    let decision;
    if (explicit) {
      const policy=quota?.routingPolicy, role=canonicalHarnessRole(input.agent) ?? input.agent;
      const candidates=policy?.roles?.[input.agent] ?? policy?.roles?.[role];
      const candidate=Array.isArray(candidates) && candidates.find(item=>item?.ref===explicit);
      if (!candidate) throw reviewFamilyError();
      const explicitPolicy={...policy,roles:{...policy.roles,[input.agent]:[candidate]}};
      decision=chooseCandidate({input,quota:{...quota,routingPolicy:explicitPolicy}});
    } else decision=chooseCandidate({input,quota});
    if (!decision) throw reviewFamilyError();
    return {selected:decision.ref,configured,observed,source:decision.reason,pace:decision.pace,
      modelOverride:explicit,behaviorProfile:decision.profile,reviewOf:input.routing?.reviewOf ?? null,
      poolPacing:decision.pacing,taskFit:decision.taskFit,explanation:decision.explanation};
  }
  const decision = !override && chooseCandidate({input, quota});
  if (decision) return {selected:requireIndependent(decision.ref),configured,observed,source:decision.reason,pace:decision.pace,
    modelOverride:override,behaviorProfile:decision.profile,reviewOf:input.routing?.reviewOf ?? null,
    poolPacing:decision.pacing,taskFit:decision.taskFit,explanation:decision.explanation};
  const fitContext=!override && taskFitContext({input,policy:quota?.routingPolicy});
  if (fitContext?.strict && !fitContext.supportedPreferred.includes(configured)) throw taskFitError();
  const role=canonicalHarnessRole(input.agent);
  const routineNormal=!override && input.routing?.complexity==='routine' && input.routing?.risk==='normal';
  // The any-pace routine_mechanical demotion to quick-builder is disabled (r20: it never
  // matched in practice; routers tag dispatches standard/complex). Pace demotion remains.
  const mechanical=ROUTINE_MECHANICAL_DEMOTION && routineNormal && role==='builder' && input.routing?.taskType==='mechanical';
  if (routineNormal && (mechanical || (pace==='ahead' && ['builder','deep-debugger'].includes(role)))) {
    const fast=modelReference(agents.find(a=>harnessRoleIDs('quick-builder').includes(a.id??a.name))?.model);
    // Never cross providers as a pacing fallback. The worker retains its role,
    // permissions, ownership and required capabilities; only inference changes.
    if (fast && configured && fast.split('/')[0]===configured.split('/')[0]
      && (!fitContext?.strict || fitContext.supportedPreferred.includes(fast))
      // The any-pace mechanical demotion must not turn an exhausted FAST scope into a dispatch error.
      && !(mechanical && pace!=='ahead' && quota?.routingPolicy?.version===1 && quota.routingPolicy.enabled===true
        && scopedQuotaUnavailable(fast,quota,Number.isFinite(quota.routingPolicy.reservePercent) ? quota.routingPolicy.reservePercent : 2))) {selected=fast;source=pace==='ahead'?'pace_routine':'routine_mechanical';}
  }
  if (!override && input.routing && quota?.routingPolicy?.version===1 && quota.routingPolicy.enabled===true
    && scopedQuotaUnavailable(selected,quota,Number.isFinite(quota.routingPolicy.reservePercent) ? quota.routingPolicy.reservePercent : 2)) throw scopeQuotaError();
  const fallbackFit=!override && selectedTaskFit({input,policy:quota?.routingPolicy,ref:selected});
  return {selected:requireIndependent(selected),configured,observed,source,pace,modelOverride:override,...(!override ? {taskFit:fallbackFit ?? {taskType:taskTypeFor(input),band:'acceptable',evidenceStatus:'provisional',reason:'no_supported_preference'}} : {})};
}


// r30 token saving (K, C). Each model has its own prompt cache, so changing the
// model of a warm or running child re-reads its whole prefix uncached; effort
// changes keep the cache on 5.5 models. See README "Token-saving strategies".
export const ROLE_TIERS = Object.freeze({ router:'BALANCED', coordinator:'BALANCED', scout:'FAST', 'quick-builder':'FAST', builder:'BALANCED', 'senior-builder':'STRONG',
  'deep-debugger':'STRONG', architect:'STRONG', reviewer:'STRONG', verifier:'STRONG', maximum:'MAXIMUM' });
const EFFORT_RANK = { minimal:0, low:1, medium:2, high:3, xhigh:4, max:5 };
const baseModel = ref => modelReference(ref)?.split('#')[0];
const msTime = v => typeof v === 'number' && Number.isFinite(v) && v > 0 ? (v < 1e12 ? v * 1000 : v) : undefined;
// A same-child compaction completed and nothing has run since: the prefix is
// rewritten anyway, so a route change costs no extra cache miss.
export function justCompacted(record, child) {
  if (!record || child?.active) return false;
  if (record.state === 'awaiting_continuation' && record.compactionOutcome?.status === 'completed' && record.compactionOutcome.id === record.compactionID) return true;
  const mid = record.midRunCompaction?.last;
  return Boolean(mid?.status === 'completed' && child?.lastAssistantID && child.lastAssistantID === record.compactedThrough);
}
export function childCacheState(child, { now = Date.now(), windowMs }) {
  if (!child) return undefined;
  if (child.active === true) return { state:'running' };
  const at = msTime(child.contextObservedAt);
  if (at !== undefined && now - at >= 0 && now - at < windowMs) return { state:'warm', ageMs: now - at };
  return undefined;
}
export function effortTarget({ input, config }) {
  const role = canonicalHarnessRole(input?.agent) ?? input?.agent;
  if (config?.roles?.[role]) return { effort: config.roles[role], basis: 'role' };
  const tier = ROLE_TIERS[role];
  if (tier && config?.tiers?.[tier]) return { effort: config.tiers[tier], basis: 'tier' };
  const complexity = input?.routing?.complexity;
  if (complexity && config?.complexity?.[complexity]) return { effort: config.complexity[complexity], basis: 'complexity' };
  return undefined;
}
function applyEffortMap(result, { input, quota, config }) {
  const EFFORT_SOURCES = new Set(['configured_role', 'pace_routine', 'routine_mechanical']);
  if (!EFFORT_SOURCES.has(result.source) || result.modelOverride || input.model !== undefined || input.routing?.reviewIndependence === 'required') return result;
  const target = effortTarget({ input, config });
  const parts = modelParts(result.selected);
  if (!target || !parts || target.effort === parts.variant) return result;
  const base = { from: parts.variant, to: target.effort, basis: target.basis };
  // Never lower effort for high-risk work on a complexity guess.
  const lower = EFFORT_RANK[target.effort] < (EFFORT_RANK[parts.variant] ?? 99);
  if (lower && input.routing?.risk === 'high') return { ...result, effortMap: { ...base, applied: false, reason: 'high_risk_keeps_effort' } };
  // Fable r30 #6: tier mappings only raise effort (STRONG/MAXIMUM at xhigh/max stay there).
  if (lower && target.basis === 'tier') return { ...result, effortMap: { ...base, applied: false, reason: 'tier_raise_only' } };
  if (taskFitContext({ input, policy: quota?.routingPolicy }).strict) return { ...result, effortMap: { ...base, applied: false, reason: 'strict_task_fit' } };
  // parity 4.11: while the weekly pace is ahead, never raise builder effort (medium -> high carried most spend).
  const role = canonicalHarnessRole(input?.agent) ?? input?.agent;
  if (!lower && result.pace === 'ahead' && /build/.test(String(role ?? ''))) return { ...result, effortMap: { ...base, applied: false, reason: 'pace_ahead_no_raise' } };
  const next = { ...parts, variant: target.effort, ref: `${parts.providerID}/${parts.id}#${target.effort}` };
  if (!catalogHasVariant(quota?.catalog, next)) return { ...result, effortMap: { ...base, applied: false, reason: 'variant_unavailable' } };
  return { ...result, selected: next.ref, effortMap: { ...base, applied: true, reason: 'same_model_effort' } };
}
export function selectDispatchModel(args) {
  const { input, record, child } = args;
  const tokenSaving = args.tokenSaving ?? loadTokenSavingConfig();
  const now = args.now ?? Date.now();
  const log = args.log ?? logTokenSaving;
  const continuation = Boolean(child);
  const compacted = continuation && justCompacted(record, child);
  const keep = tokenSaving.cacheKeep;
  let result, rerouted = false;
  if (compacted && keep.enabled && keep.rerouteAfterCompaction && record?.routing?.selected && !record.routing.reviewProvenance
    && !record.modelOverride && input.model === undefined && input.routing?.reviewIndependence !== 'required' && input.continuationEffort !== 'reassess') {
    // Pacing/demotion decisions apply again right after a compaction.
    const fresh = selectDispatchModelBase({ ...args, record: { ...record, routing: undefined } });
    // Fable r30 #3: pacing/demotion only; never change provider for an admitted lane.
    if (fresh.selected?.split('/')[0] === record.routing.selected.split('/')[0] && ['configured_role', 'pace_routine', 'routine_mechanical'].includes(fresh.source)) {
      result = { ...fresh, ...(record.routing.taskFit && !fresh.taskFit ? { taskFit: record.routing.taskFit } : {}) };
      rerouted = true;
      if (result.selected !== record.routing.selected) result = { ...result, postCompactionReroute: { from: record.routing.selected, to: result.selected } };
    } else result = selectDispatchModelBase(args);
  } else result = selectDispatchModelBase(args);
  if (tokenSaving.effort.enabled && (!continuation || rerouted)) result = applyEffortMap(result, { input, quota: args.quota, config: tokenSaving.effort });
  if (!continuation || !keep.enabled || compacted) return result;
  // K: a continuation of a warm or running child keeps its current model unless
  // the caller explicitly asked for another model or a reset.
  if (input.model !== undefined || input.resetModel === true || input.routing?.reviewIndependence === 'required') return result;
  const current = modelReference(child.model) ?? modelReference(record?.routing?.selected);
  if (!current || !result.selected || baseModel(current) === baseModel(result.selected)) return result;
  const role = canonicalHarnessRole(input.agent) ?? input.agent;
  // Fable r30 #4: the 1h window only where the 1h TTL can exist (Anthropic parents).
  let parent = (tokenSaving.parentCacheTtl?.enabled && (tokenSaving.parentCacheTtl.roles ?? []).includes(role) && current.startsWith('anthropic/'));
  // r32 item 2: once the TTL breaker trips, parents are back on the 5m cache, so the warm window is too.
  if (parent) { try { if ((args.ttlBreaker ?? parentTtlBreaker()).state()) parent = false; } catch { parent = false; } }
  // Fable r30 #5: never pin a child to a pool whose scoped quota is unavailable.
  const policy = args.quota?.routingPolicy;
  if (scopedQuotaUnavailable(current, args.quota, Number.isFinite(policy?.reservePercent) ? policy.reservePercent : 2)) return result;
  const cache = childCacheState(child, { now, windowMs: parent ? keep.parentWarmMs : keep.warmMs });
  if (!cache) return result;
  const cacheKeep = { kept: current, suppressed: result.selected, suppressedSource: result.source, reason: `child_${cache.state}`, ...(cache.ageMs !== undefined ? { ageMs: cache.ageMs } : {}) };
  try { log({ event: 'model_switch_suppressed', child: child.id, agent: input.agent, ...cacheKeep }); } catch {}
  return { ...result, selected: current, source: 'cache_keep', cacheKeep };
}


function canonicalScopeName(value) {
  if (typeof value !== 'string') return undefined;
  const canonical=value.toLowerCase().replace(/[^a-z0-9]/g,'');
  return canonical || undefined;
}
function scopedNamesForReference(ref) {
  const [provider, rawModel] = ref.split('/',2);
  const bareModel=rawModel?.split('#')[0];
  const model=canonicalScopeName(bareModel);
  if (!model) return [];
  const names=[model];
  // Anthropic usage reports a reviewed model-family label (for example
  // "Fable") while its catalog entry is a versioned claude-fable-* ID. This
  // structural adapter is deliberately bounded; it is not fuzzy matching or a
  // capability ranking.
  const family=provider==='anthropic' && bareModel?.match(/^claude-([A-Za-z0-9]+)-\d+(?:-\d+)*$/i)?.[1];
  const canonicalFamily=canonicalScopeName(family);
  if (canonicalFamily) names.push(canonicalFamily);
  return names;
}
function knownScopeNames(catalog, provider) {
  if (!Array.isArray(catalog)) return new Set();
  return new Set(catalog.filter(model=>model?.providerID===provider)
    .flatMap(model=>scopedNamesForReference(`${provider}/${model.id}`)));
}
function scopeRelation(window, ref, catalog) {
  if (window.scope === 'account') return 'applicable';
  const [provider]=ref.split('/',1), labels=[window.model,window.model_family].map(canonicalScopeName).filter(Boolean);
  if (!labels.length) return 'ambiguous';
  const models=scopedNamesForReference(ref);
  if (labels.some(label=>models.includes(label))) return 'applicable';
  return labels.every(label=>knownScopeNames(catalog,provider).has(label)) ? 'unrelated' : 'ambiguous';
}
function scopedQuotaUnavailable(ref, quota, reserve) {
  const provider=ref?.split('/')[0], pool=quota?.pools?.[provider];
  if (!pool || !Array.isArray(pool.windows)) return false;
  const now=Date.now();
  for (const window of pool.windows) {
    const relation=scopeRelation(window,ref,quota.catalog);
    if (relation==='ambiguous') return true;
    if (relation==='applicable' && window.scope!=='account'
      && (!Number.isFinite(window.used_percent) || window.used_percent>=100-reserve || window.locked_reason
        || timestamp(window.resets_at)===null || timestamp(window.resets_at)<=now)) return true;
  }
  return false;
}
function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function weeklyPacingWindows(windows, now) {
  // A weekly pace is useful only when its normalized duration and reset establish
  // an allowance cycle (the normalizer labels inferred durations). Do not manufacture a pace from incomplete data.
  return windows.filter(w => Number.isFinite(w.pace_delta)
    && Number.isFinite(w.duration_minutes) && w.duration_minutes >= 10080
    && timestamp(w.resets_at) !== null && timestamp(w.resets_at) > now);
}
function isIdleUnstartedAccountSession(provider, window) {
  return provider === 'anthropic' && window?.scope === 'account' && window?.kind === 'session'
    && window?.used_percent === 0 && window?.reset_state === 'unstarted'
    && !window?.locked_reason && timestamp(window.resets_at) === null;
}
function candidateState(candidate, quota, reserve) {
  const provider = candidate.ref.split('/')[0], pool = quota?.pools?.[provider];
  if (provider === 'anthropic' && quota?.anthropicFinancialPolicy?.mode === 'invalid') return;
  const now=Date.now(), checked = Date.parse(pool?.checked_at);
  const creditMode=provider === 'anthropic'
    && quota?.anthropicFinancialPolicy?.mode === 'app_managed_credits'
    && pool?.financial?.extra_usage_enabled === true;
  if (!pool || (!creditMode && pool.availability !== 'available') || !Number.isFinite(checked) || now-checked > 120000 || checked>now+5000) return;
  if (provider === 'anthropic' && !creditMode && pool.financial?.extra_usage_enabled !== false) return;
  if (provider === 'openai' && pool.credit_risk !== 'none') return;
  const relations=(pool.windows ?? []).map(window=>({window,relation:scopeRelation(window,candidate.ref,quota.catalog)}));
  if (relations.some(entry=>entry.relation==='ambiguous')) return;
  const windows=relations.filter(entry=>entry.relation==='applicable').map(entry=>entry.window);
  if (!windows.length || windows.some(w => !Number.isFinite(w.used_percent) || w.locked_reason
    || (!isIdleUnstartedAccountSession(provider, w) && (timestamp(w.resets_at) === null || timestamp(w.resets_at) <= now)))) return;
  const paid=creditMode && windows.some(w=>w.used_percent>=100-reserve);
  if (!paid && (pool.availability !== 'available' || windows.some(w=>w.used_percent>=100-reserve))) return;
  if (candidate.requiresScopedQuota && !windows.some(w => w.scope !== 'account')) return;
  if (Array.isArray(quota.catalog)) {
    const [key,variant] = candidate.ref.split('#'), slash=key.indexOf('/');
    const model = quota.catalog.find(m=>m.providerID===key.slice(0,slash) && m.id===key.slice(slash+1));
    if (!model || (variant && !(model.variants??[]).some(v=>(typeof v==='string'?v:v.id)===variant))) return;
  } else return; // Newly selected routes must exist in the settled runtime catalog.
  if (paid) return {score:undefined,pressure:false,pace:'unknown',paid:true,pacing:undefined};
  const deltas=windows.map(w=>w.pace_delta).filter(Number.isFinite);
  // A high weekly percentage alone is expected near a reset. Pressure comes
  // from being ahead of an applicable pace, or a genuinely short-window cap.
  const pressure=windows.some(w=>w.pace_delta>10
    || (Number.isFinite(w.duration_minutes) && w.duration_minutes<10080 && w.used_percent>=90));
  const weekly=weeklyPacingWindows(windows,now);
  // All applicable weekly caps constrain the route. The largest delta is the
  // limiting cap: it is the one furthest ahead of its own cycle target.
  const limiting=weekly.reduce((best,w)=>!best || w.pace_delta>best.pace_delta
    || (w.pace_delta===best.pace_delta && timestamp(w.resets_at)<timestamp(best.resets_at)) ? w : best,null);
  const delta=limiting?.pace_delta;
  const deficit=Math.max(0,-(delta??0));
  const reset=timestamp(limiting?.resets_at);
  const remaining=limiting ? Math.max(0,Math.min(1,(reset-now)/(limiting.duration_minutes*60_000))) : 1;
  // Spend useful behind-pace capacity before that allowance resets, without
  // allowing reset proximity to outweigh the underlying deficit by more than 2x.
  const score=limiting ? -delta + Math.min(deficit,deficit*(1-remaining)) : undefined;
  const pacing=limiting ? {provider,limitingWeeklyPaceDelta:delta,limitingWeeklyResetsAt:limiting.resets_at} : undefined;
  return {score,pressure,pace:pressure?'ahead':limiting ? (deltas.length&&deltas.every(v=>v < -10)?'behind':'normal') : 'unknown',pacing,paid:false};
}
export function chooseCandidate({input,quota}) {
  const policy=quota?.routingPolicy;
  if (policy?.version!==1 || policy.enabled!==true || !input.routing) return;
  const role=canonicalHarnessRole(input.agent) ?? input.agent;
  const candidates=policy.roles?.[input.agent] ?? policy.roles?.[role];
  if (!Array.isArray(candidates)) return;
  const fitContext=taskFitContext({input,policy});
  const reserve=Number.isFinite(policy.reservePercent)?Math.max(0,Math.min(10,policy.reservePercent)):2;
  const author=modelReference(input.routing.reviewProvenance?.model) ?? modelReference(input.routing.reviewOf), authorProvider=author?.split('/')[0];
  const requiredCrossFamily=input.routing.reviewIndependence==='required';
  const choices=candidates.flatMap((c,index)=>{
    if (!c || !modelReference(c.ref) || c.enabled===false) return [];
    // Role candidates are explicitly approved capability peers, not price-ranked.
    const state=candidateState(c,quota,reserve);if(!state)return [];
    const independent=Boolean(authorProvider && c.ref.split('/')[0]!==authorProvider);
    const fit=candidateFit(c,fitContext.taskType);
    return [{...c,...state,index,independent,fit}];
  });
  if(!choices.length) return;
  const eligible=(fitContext.strict ? choices.filter(c=>c.fit.band==='preferred') : choices)
    .filter(c=>!requiredCrossFamily || c.independent);
  if (!eligible.length) return;
  // For requested independent review, prefer a capable different family when
  // its pool is healthy; a depleted pool never wins solely for diversity.
  const routine=input.routing?.complexity==='routine' && input.routing?.risk==='normal';
  const compare=(a,b)=>(Number(a.pressure)-Number(b.pressure))
    || (routine ? 0 : (a.fit.band===b.fit.band ? 0 : a.fit.band==='preferred' ? -1 : 1))
    // Unknown weekly pace remains eligible (including a one-pool profile), but
    // cannot be treated as a neutral measured allowance when a peer is known.
    || (Number(a.pace==='unknown')-Number(b.pace==='unknown'))
    || ((b.independent&&b.pace!=='ahead'&&b.pace!=='unknown'?40:0)+(b.score ?? 0))-((a.independent&&a.pace!=='ahead'&&a.pace!=='unknown'?40:0)+(a.score ?? 0))
    || a.index-b.index;
  eligible.sort(compare);
  // Paid capacity has no synthetic pace, reserve, balance, or prepaid-score.
  // If normal ranking reaches it, a healthy included peer with the same fit
  // wins without making mixed-fit/pressure ordering non-transitive.
  const paidChoice=eligible[0];
  const chosen=paidChoice?.paid
    ? eligible.filter(choice=>!choice.paid && choice.fit.band===paidChoice.fit.band).sort(compare)[0] ?? paidChoice
    : paidChoice;
  const pressureTradeoff=!routine && chosen.fit.band==='acceptable' && choices.some(c=>c.fit.band==='preferred' && c.pressure) && !chosen.pressure;
  const explanation=fitContext.strict ? 'protected_task_fit_floor'
    : pressureTradeoff ? 'healthy_acceptable_over_pressured_preferred'
    : routine ? 'routine_quota_balance'
    : chosen.fit.band==='preferred' ? 'supported_task_fit_preference'
    : fitContext.supportedPreferred.length ? 'acceptable_when_preferred_ineligible'
    : 'no_supported_preference_quota_balance';
  return {...chosen,profile:policy.profiles?.[chosen.profile] ?? chosen.profile,reason:authorProvider&&chosen.independent?'cross_family_review':'subscription_pool_selection',
    taskFit:{taskType:fitContext.taskType,band:chosen.fit.band,evidenceStatus:chosen.fit.evidenceStatus,reason:chosen.fit.reason},
    explanation};
}

// parity 4.9 / 4.10: role escalation and re-review tiering.
// reviewRounds: prior review verdicts on this task (oldest first), e.g. ['needs_fixes','needs_fixes'].
// brakeOn: the weekly budget brake is active (no Opus builds while it is on).
export function builderEscalation({ agent, risk, reviewRounds = [], brakeOn = false } = {}) {
  const role = canonicalHarnessRole(agent) ?? agent;
  if (role !== 'builder') return undefined;
  const needsFixes = reviewRounds.filter(v => v === 'needs_fixes').length;
  const reason = risk === 'high' ? 'risk_high' : needsFixes >= 2 ? 'second_needs_fixes' : undefined;
  if (!reason) return undefined;
  if (brakeOn) return { agent: role, escalated: false, reason: `${reason}_brake_on` };
  return { agent: 'senior-builder', escalated: true, reason, freshChild: true };
}
// Reviewer/verifier tier: first pass and risk-high tasks stay STRONG (Opus); round 2+
// of the same task uses BALANCED with a brief scoped to the diff since the last
// reviewed tree plus the open findings.
export function reviewRoundTier({ agent, risk, round = 1, lastReviewedTree, openFindings = [] } = {}) {
  const role = canonicalHarnessRole(agent) ?? agent;
  if (!['reviewer', 'verifier'].includes(role)) return undefined;
  if (!(round >= 2) || risk === 'high') return { tier: 'STRONG', round, reason: risk === 'high' ? 'risk_high_stays_strong' : 'first_pass' };
  const findings = openFindings.filter(f => typeof f === 'string' && f.trim()).slice(0, 20);
  const scope = [`Re-review round ${round}: review only the diff since the last reviewed tree${lastReviewedTree ? ` ${String(lastReviewedTree).slice(0, 40)}` : ''} (git diff <last-reviewed>..HEAD) and confirm each open finding is resolved.`,
    ...(findings.length ? ['Open findings:', ...findings.map(f => `- ${f.slice(0, 400)}`)] : [])].join('\n');
  return { tier: 'BALANCED', round, reason: 'rereview_round', briefScope: scope };
}
