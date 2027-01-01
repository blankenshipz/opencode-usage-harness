import './setup-isolation.mjs';
import { test } from 'node:test';
// Hermetic default: a persisted operator choice must not change these fixtures.
process.env.HARNESS_COMPACTION_TOKENS = '120000';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { installTaskDispatch, hasCapability, resolvePublicationScope, dispatchReviewRequirement, jsonMetadata, settleSubagentResult, HANDOFF_RESULT_LIMIT } from '../plugins/v2/task-dispatch.mjs';
import { createV2TaskOutcomes } from '../plugins/v2/task-outcomes.mjs';
import { setIntent } from '../plugins/v2/task-intent.mjs';
import { createRegistry } from '../plugins/v2/dispatch-registry.mjs';
import { createWorkerProgress } from '../plugins/v2/worker-progress.mjs';
import { rootProgressReminder, ROOT_PROGRESS_MS } from '../plugins/v2/root-progress.mjs';
import { terminalSettlementEligibility } from '../plugins/v2/terminal-settlement.mjs';
import { summarizeTaskDispatchStatus } from '../plugins/v2/task-dispatch-status-summary.mjs';
const agents = JSON.parse(fs.readFileSync(new URL('./fixtures/agents.json', import.meta.url)));
const intent = {outcome:'Working release',target:'Local backend',nonGoals:[],authorizedEffects:['Local changes'],assumptions:[],checks:[{id:'backend',description:'Actual backend check',mode:'local'}],sourceMessageIDs:['msg_user']};
const base = { background:false,intentRevision:1,checkIds:['backend'],taskId:'release',workKey:'backend',operation:'implement',agent:'builder',description:'Fix backend',prompt:'Implement requested backend checks',requiredCapabilities:['edit','shell'],writePaths:['backend'] };
test('status summary keeps routing and recovery actions while excluding prompt history and receipts', () => {
 const summary = summarizeTaskDispatchStatus({owners:[{taskId:'release',workKey:'backend',childID:'child-1',parentID:'root',agent:'builder',operation:'implement',intentRevision:3,checkIds:['backend'],admissionGeneration:4,compactionID:'compact-4',compactionOutcome:{id:'compact-4',status:'failed'},routing:{selected:'openai/model#high',effortDecision:{selected:'openai/model#high',reason:'fixture'}},recordedState:'denied',effectiveState:'denied',nativeExecution:{active:false},collection:{action:'task_dispatch_collect',taskId:'release',workKey:'backend',sessionID:'child-1',generation:4},writePaths:['backend'],externalWrites:['/tmp/owned'],externalGrant:{grantID:'grant-1',expiresAt:99,externalRoot:'/secret'},workCheckpoint:{due:true,highContext:{used:9},taskReview:{due:false},limits:{steps:30}},verificationAttempt:{id:'attempt-1',phase:'ready',expiresAt:88,expired:false,readiness:{receiver:true,observer:true,recorder:true},livenessVerified:false,selfReported:true,receipt:'SECRET receipt',evidence:'SECRET evidence'},denial:{category:'native_permission',action:'recover'},rebind:{action:'rebind_same_child'},continuationOwner:{action:'recover_same_child'},activeDescendants:['grandchild'],attention:{progressState:'needs_user_action',nextAction:'inspect'},prompt:'SECRET prompt',history:['SECRET history'],completionReceipt:{assistantID:'SECRET receipt'}}],userActions:[{action:'resume_same_child',sessionID:'child-1'}],taskWork:{steps:2,continuations:1,due:false,limits:{steps:240,continuations:12},history:['SECRET']}});
 assert.equal(summary.owners[0].taskId,'release'); assert.equal(summary.owners[0].routing.selected,'openai/model#high');
 assert.equal(summary.owners[0].routing.effort,'high'); assert.deepEqual(summary.owners[0].collection.sessionID,'child-1');
 assert.equal(summary.owners[0].compactionID,'compact-4'); assert.equal(summary.owners[0].compactionOutcome.status,'failed');
 assert.equal(summary.owners[0].agent,'builder'); assert.equal(summary.owners[0].intentRevision,3); assert.deepEqual(summary.owners[0].workCheckpoint,{due:true,highContext:{used:9},taskReview:{due:false},limits:{steps:30}});
 assert.equal(summary.owners[0].blocker.nextAction,'inspect'); assert.deepEqual(summary.owners[0].activeDescendants,['grandchild']);
 assert.equal(summary.owners[0].verificationAttempt.phase,'ready'); assert.equal(summary.owners[0].verificationAttempt.expiresAt,88); assert.equal(summary.owners[0].verificationAttempt.receipt,undefined); assert.deepEqual(summary.owners[0].externalGrant,{grantID:'grant-1',expiresAt:99});
 const encoded=JSON.stringify(summary); assert.equal(encoded.includes('SECRET'),false); assert.equal(summary.owners[0].prompt,undefined); assert.equal(summary.owners[0].completionReceipt,undefined);
 assert.equal(summarizeTaskDispatchStatus({owners:[{routing:{selected:'provider/model'}}]}).owners[0].routing.effort,undefined);
 const expired=summarizeTaskDispatchStatus({owners:[{verificationAttempt:{id:'attempt-1',phase:'expired',expired:true,failureKey:'device_timeout',livenessVerified:false,selfReported:true}}]}); assert.equal(expired.owners[0].verificationAttempt.phase,'expired'); assert.equal(expired.owners[0].verificationAttempt.failureKey,'device_timeout');
});
test('summary input is optional and default status remains the full status shape', async t => {
 const h=await harness(t); await h.call({...base,background:true});
 const full=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 const summarized=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 assert.equal(typeof full.owners[0].routing.source,'string');
 assert.equal(summarized.owners[0].description,undefined); assert.equal(summarized.owners[0].prompt,undefined);
 assert.equal(summarized.owners[0].taskId,'release'); assert.equal(summarized.owners[0].writePaths.includes('backend'),true);
});
test('status neither reconciles nor delivers or exposes another root recovery',async t=>{
 const h=await harness(t);
 const {quotaRecoveryReceipt,enqueueQuotaRecovery}=await import('../plugins/v2/quota-recovery.mjs');
 h.sessions.push({id:'other-root',agent:'router',directory:'/project',active:false},
  {id:'other-child',parentID:'other-root',agent:'builder',directory:'/project',active:false,lastCompaction:{id:'msg_other_compact',status:'completed'}});
 const error=Object.assign(new Error('fixture'),{code:'SUBSCRIPTION_QUOTA_CHECK_FAILED',quota:{category:'telemetry_failure'},detail:{reason:'timeout'}});
 await h.registry('/project',async(state,save)=>{
  state.records.push({key:'other',rootID:'other-root',parentID:'other-root',childID:'other-child',taskId:'other-task',workKey:'other',state:'compacting',compactionID:'msg_other_compact',admissionGeneration:1});
  enqueueQuotaRecovery(state,quotaRecoveryReceipt({error,parentID:'other-root',childID:'other-child',generation:1}));await save();
 });
 const notices=[];h.ctx.session.synthetic=async input=>notices.push(input);
 const status=JSON.parse((await h.call({},'task_dispatch_status')).content);
 assert.equal(notices.length,0);assert.deepEqual(status.quotaRecoveryPending,[]);
 assert.equal(JSON.stringify(status).includes('other-child'),false);
 await h.registry('/project',async state=>{const other=state.records.find(r=>r.key==='other');assert.equal(other.state,'compacting');assert.equal(other.compactionOutcome,undefined);assert.equal(state.quotaRecoveryOutbox[0].deliveredAt,undefined);});
});
// Harness handoff content is the bounded child report (foreground wrapper or
// native background text) followed by one identity/collect line.
const reportOf = result => {
 const [body] = result.content.split('\n\nHarness handoff '); assert.match(result.content, /\n\nHarness handoff (completed in foreground|admitted in background): \{/);
 return body.replace(/^<subagent [^>]*>\n/, '').replace(/\n<\/subagent>$/, '');
};
async function harness(t, custom, nativeInput, dispatchOptions={}) {
 const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'dispatch-test-'));t.after(()=>fsp.rm(dir,{recursive:true,force:true}));
 const sessions=[{id:'root',agent:'router',directory:'/project',active:true}];const calls=[];const tools=new Map();
 const native={name:'subagent',description:'Native subagent',input:nativeInput??{type:'object',properties:{agent:{type:'string'},description:{type:'string'},prompt:{type:'string'},model:{type:'string'},sessionID:{type:'string'},background:{type:'boolean'}},required:['agent','description','prompt']},execute:async(input,context)=>{
  calls.push(input); if(custom)return custom(input,context,sessions,calls);
  const id=input.sessionID??`ses_${calls.length}`;let child=sessions.find(s=>s.id===id);
  if(!child){child={id,parentID:context.sessionID,agent:input.agent,directory:'/project',active:true};sessions.push(child);}
  await context.progress({sessionID:id,status:'running'});child.active=!!input.background;
  return {output:{sessionID:id,status:child.active?'running':'completed',output:'OK'},content:'OK',metadata:{sessionID:id,status:child.active?'running':'completed'}};
 }};const rawNative={...native};tools.set('subagent',native);
 const ctx={location:{directory:'/project'},agent:{list:async()=>({data:Object.entries(agents).map(([id,a])=>({id,...a}))})},tool:{transform:async fn=>{assert.notEqual(fn.constructor.name,'AsyncFunction','native editor transformations must be synchronous');return fn({get:n=>tools.get(n),update:(n,fn)=>fn(tools.get(n)),add:tool=>tools.set(tool.name,tool)});}}};
 const registry=createRegistry(dir);await registry('/project',async(state,save)=>{setIntent(state,{rootID:'root',taskId:'release',intent,expectedRevision:0,actorSessionID:'root'});await save();});
 const hooks=new Map();ctx.session={hook:async(name,fn)=>{const previous=hooks.get(name);hooks.set(name,async event=>{if(previous)await previous(event);return fn(event);});}};
 const runtime=await installTaskDispatch(ctx,{registry,globalRegistry:createRegistry(path.join(dir,'global-writers')),loadSessions:async()=>sessions,loadSources:async()=>['msg_user','msg_correction'],loadRoutingPolicy:()=>undefined,resolvePublicationScope:async()=>({checkout:'.worktrees/pub',commonGit:'.git'}),selfCheck:false,loadVerdicts:()=>[],...dispatchOptions});
 const call=(input,tool='task_dispatch',sessionID='root')=>tools.get(tool).execute(input,{sessionID,agent:'router',progress:async()=>{}});
 return {call,sessions,calls,tools,ctx,dir,registry,rawNative,hooks,runtime};
}
test('configured roles retain capability ceilings',()=>{
 assert.equal(hasCapability(agents.coordinator,'shell'),false);assert.equal(hasCapability(agents.coordinator,'delegate'),true);
 assert.equal(hasCapability(agents.builder,'shell'),true);assert.equal(hasCapability(agents.builder,'edit'),true);assert.equal(hasCapability(agents.builder,'delegate'),false);assert.equal(hasCapability(agents.scout,'shell'),false);
});
test('worker progress publishes only a bounded live snapshot and disconnects cleanly', async () => {
 let begin, release; const started = new Promise(resolve => { begin = resolve; });
 const stream = { async *[Symbol.asyncIterator]() { begin(); await new Promise(resolve => { release = resolve; }); yield { type:'session.tool.input.started', data:{sessionID:'ses_leaf',id:'tool_1',name:'shell',input:'SECRET=never-forward'} }; await new Promise(() => {}); } };
 const updates=[]; const tracker=createWorkerProgress({event:{subscribe:()=>stream}},{loadSessions:async()=>[{id:'ses_child'},{id:'ses_leaf',parentID:'ses_child'}],minInterval:30});
 const handle=tracker.attach(async update=>updates.push(update)); await handle.native({sessionID:'ses_child',status:'running',output:'SECRET=never-forward'});
 await started; release(); await new Promise(resolve=>setTimeout(resolve,10)); assert.equal(updates.length,1); await new Promise(resolve=>setTimeout(resolve,35));
 const latest=updates.at(-1); assert.deepEqual(latest,{sessionID:'ses_child',status:'running',toolCalls:[{tool:'shell',status:'running'}],summary:[{id:'worker:ses_child',tool:'shell',state:{status:'running',title:'Active'}}],workerProgress:{state:'working',tool:'shell',updatedAt:latest.workerProgress.updatedAt}});
 assert.equal(JSON.stringify(updates).includes('SECRET'),false);
 handle.close(); tracker.dispose(); assert.equal(updates.length,2);
});
test('native and wrapper both reject incapable Git history routing before native execution',async t=>{
 const h=await harness(t);for(const tool of ['task_dispatch','subagent']) {
 await assert.rejects(h.call({...base,operation:'inspect',agent:'scout',prompt:'Inspect Git history for the latest vendor',requiredCapabilities:[]},tool),/cannot perform shell/);
 await assert.rejects(h.call({...base,operation:'coordinate',agent:'coordinator',requiredCapabilities:['shell','delegate']},tool),/cannot perform shell/);
 await assert.rejects(h.call({agent:'builder'},tool),/taskId/);
 }assert.equal(h.calls.length,0);
});
test('capability mismatch is a structured preflight failure with no quota, native, or registry side effect',async t=>{
 let quotaReads=0;const h=await harness(t,undefined,undefined,{loadQuota:async()=>{quotaReads++;return {};}});
 const list=h.ctx.agent.list;h.ctx.agent.list=async()=>({data:[...(await list()).data,{...(await list()).data.find(agent=>agent.id==='scout'),id:'harness-reviewer'}]});
 let before;await h.registry('/project',async state=>{before=JSON.stringify(state);});
 await assert.rejects(h.call({...base,operation:'inspect',agent:'harness-reviewer',requiredCapabilities:['shell'],writePaths:[],routing:{complexity:'routine',risk:'normal'},model:'anthropic/fixture-opus#high'}),error=>{
  assert.equal(error.code,'TASK_DISPATCH_CAPABILITY_MISMATCH');assert.equal(error.category,'assignment_validation');assert.match(error.message,/TASK_DISPATCH_CAPABILITY_MISMATCH/);assert.match(error.message,/cannot perform shell/);assert.match(error.message,/not native permission denial/);return true;
 });
 assert.equal(quotaReads,0);assert.equal(h.calls.length,0);
 await h.registry('/project',async state=>assert.equal(JSON.stringify(state),before));
 const accepted=await h.call({...base,routing:{complexity:'routine',risk:'normal'},model:'anthropic/fixture-opus#high'});
 assert.equal(reportOf(accepted),'OK');assert.equal(quotaReads,1);assert.equal(h.calls.length,1);assert.equal(h.calls[0].model,'anthropic/fixture-opus#high');
});
test('capability mismatch cannot reclassify or recover an existing native denial',async t=>{
 let attempts=0;const h=await harness(t,async(input,context,sessions)=>{
  attempts++;const id=input.sessionID??'ses_denied';if(!sessions.some(session=>session.id===id))sessions.push({id,parentID:'root',agent:'builder',directory:'/project',active:false});
  await context.progress({sessionID:id,status:'running'});throw new Error('Subagent denied: builder');
 });
 await assert.rejects(h.call(base),/Subagent denied/);assert.equal(attempts,1);
 for(const continuation of [{sessionID:'ses_denied'},{}]) await assert.rejects(h.call({...base,agent:'scout',operation:'inspect',requiredCapabilities:['shell'],writePaths:[],...continuation}),error=>{
  assert.notEqual(error.code,'TASK_DISPATCH_CAPABILITY_MISMATCH');assert.match(error.message,/continuation must be the same role|remains denied/);return true;
 });
 await h.registry('/project',async state=>{assert.equal(state.records[0].childID,'ses_denied');assert.equal(state.records[0].denial.category,'native_permission');});
 await assert.rejects(h.call({...base,sessionID:'ses_denied'}),/remains denied \(native_permission\)/);assert.equal(attempts,1);
});
test('an existing valid child cannot receive new-assignment capability correction',async t=>{
 const h=await harness(t);const first=await h.call({...base,background:true});const id=first.metadata.sessionID;
 await assert.rejects(h.call({...base,agent:'scout',operation:'inspect',requiredCapabilities:['shell'],writePaths:[],sessionID:id}),error=>{
  assert.notEqual(error.code,'TASK_DISPATCH_CAPABILITY_MISMATCH');assert.match(error.message,/continuation must be the same role/);return true;
 });
 assert.equal(h.calls.length,1);
});
test('local task-fit floor survives failed advisory telemetry before native dispatch',async t=>{
 const policy={version:1,enabled:true,roles:{builder:[{ref:'anthropic/fixture-opus#high',taskFit:{implementation:{band:'preferred',evidence_status:'supported',evidence_ref:'fixture-receipt'}}}]}};
 let reads=0;const h=await harness(t,undefined,undefined,{loadRoutingPolicy:()=>policy,loadQuota:async()=>{reads++;throw new Error('fixture telemetry unavailable');}});
 await assert.rejects(h.call({...base,routing:{complexity:'complex',risk:'high',taskType:'implementation'}}),error=>error.code==='ROUTING_TASK_FIT_UNAVAILABLE');
 assert.equal(reads,1);assert.equal(h.calls.length,0);
 await h.registry('/project',async state=>assert.equal(state.records.length,0));
});
test('invalid task classification or local fit policy never falls through to execution',async t=>{
 let reads=0;const h=await harness(t,undefined,undefined,{loadQuota:async()=>{reads++;return {};}});
 await assert.rejects(h.call({...base,routing:{complexity:'standard',risk:'normal',taskType:'invented'}}),/invalid routing assessment/);
 assert.equal(reads,0);assert.equal(h.calls.length,0);
 const broken=await harness(t,undefined,undefined,{loadRoutingPolicy:()=>{throw Object.assign(new Error('ROUTING_POLICY_INVALID'),{code:'ROUTING_POLICY_INVALID'});}});
 await assert.rejects(broken.call(base),error=>error.code==='ROUTING_POLICY_INVALID');assert.equal(broken.calls.length,0);
});
test('fresh built-in callers retain the stock subagent arguments and original executor',async t=>{
 const h=await harness(t);const stock={agent:'builder',description:'Inspect files',prompt:'Inspect the current files',background:false};
 const result=await h.tools.get('subagent').execute(stock,{sessionID:'root',agent:'build',progress:async()=>{}});
 assert.deepEqual(h.calls,[stock]);assert.equal(result.content,'OK');assert.equal(h.tools.get('subagent').input.type,'object'); const event={agent:'build',sessionID:'root',tools:{subagent:{...h.tools.get('subagent')}},system:[]}; await h.hooks.get('context')(event); assert.deepEqual(event.tools.subagent.input,h.rawNative.input); event.agent='router'; await h.hooks.get('context')(event); assert.ok(event.tools.subagent.input.required.includes('taskId'));
});
test('native callers cannot bypass managed ownership or adopt a managed child',async t=>{
 const h=await harness(t);const managed=await h.call({...base,background:true});const stock={agent:'builder',description:'Native work',prompt:'Do native work'};
 await assert.rejects(h.tools.get('subagent').execute(stock,{sessionID:'root',agent:'build',progress:async()=>{}}),/managed task/);
 h.sessions.find(session=>session.id===managed.metadata.sessionID).active=false;
 await h.registry('/project',async(state,save)=>{state.records[0].state='completed';await save();});
 await assert.rejects(h.tools.get('subagent').execute({...stock,sessionID:managed.metadata.sessionID},{sessionID:'root',agent:'build',progress:async()=>{}}),/cannot adopt managed child/);
 assert.equal(h.calls.length,1);
});
test('fresh native callers wait for a foreign active registered writer',async t=>{
 const h=await harness(t);h.sessions.push({id:'foreign-root',agent:'router',directory:'/project',active:false},{id:'foreign-writer',parentID:'foreign-root',agent:'builder',directory:'/project',active:true});
 await h.registry('/project',async(state,save)=>{state.records.push({key:'foreign',rootID:'foreign-root',parentID:'foreign-root',childID:'foreign-writer',taskId:'other',workKey:'writer',writePaths:['src'],state:'running'});await save();});
 await assert.rejects(h.tools.get('subagent').execute({agent:'builder',description:'Native work',prompt:'Do native work'},{sessionID:'root',agent:'build',progress:async()=>{}}),/registered writer/);
 assert.equal(h.calls.length,0);
});
test('native permission errors propagate without retry',async t=>{
 const h=await harness(t,async()=>{throw new Error('Subagent denied: builder SECRET-native-error');});await assert.rejects(h.call(base),/Subagent denied/);assert.equal(h.calls.length,1);
 const status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);assert.equal(status.owners[0].denial.category,'native_permission');assert.match(status.owners[0].denial.action,/Do not retry unchanged/);
 await h.registry('/project',async state=>assert.equal(JSON.stringify(state).includes('SECRET-native-error'),false));
});
test('same denied work suppresses prompt and model changes until declared recovery, then native decides again',async t=>{
 let attempts=0;const h=await harness(t,async()=>{
  attempts++;if(attempts===1)throw new Error('Subagent denied: builder');
  if(attempts===2)return {output:{error:{code:'misalignment_policy_violation',message:'Provider refusal'}}};
  return {content:'accepted',metadata:{sessionID:'ses_recovered',status:'completed'},output:{sessionID:'ses_recovered',status:'completed'}};
 });
 await assert.rejects(h.call(base),/Subagent denied/);
 await assert.rejects(h.call({...base,prompt:'totally different wording',model:'provider/other'}),/remains denied \(native_permission\)/);assert.equal(attempts,1);
 const recovery={kind:'authorization_changed',scope:'subagent:builder',inputs:['agent:builder'],authorization:'A current native permission may now admit this request',explanation:'The owner updated the applicable admission rule',reference:'policy-change-42'};
 const refused=await h.call({...base,recovery});assert.match(refused.content,/provider_refusal recorded/);assert.equal(refused.metadata.denial.category,'provider_refusal');assert.equal(attempts,2);const receipt=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);assert.equal(receipt.owners[0].denial.category,'provider_refusal');
 await assert.rejects(h.call({...base,recovery,prompt:'again'}),/remains denied \(provider_refusal\)/);assert.equal(attempts,2);
 await assert.rejects(h.call({...base,recovery:{...recovery,explanation:'Same referenced evidence, paraphrased explanation'}}),/remains denied \(provider_refusal\)/);assert.equal(attempts,2);
 const providerRecovery={...recovery,kind:'authorization_changed',authorization:'The provider authorization was refreshed',reference:'provider-change-43'};
 const accepted=await h.call({...base,recovery:providerRecovery});assert.equal(reportOf(accepted),'accepted');assert.equal(attempts,3);
});
test('denial receipts survive reload and unrelated work remains eligible',async t=>{
 const h=await harness(t,async(input)=>{if(input.description==='Fix backend')throw new Error('Subagent denied: builder');return {content:'other',metadata:{sessionID:'ses_other',status:'completed'},output:{sessionID:'ses_other',status:'completed'}};});
 await assert.rejects(h.call(base),/Subagent denied/);
 const recreated=new Map([['subagent',{...h.rawNative}]]);
 await installTaskDispatch({...h.ctx,tool:{transform:async fn=>fn({get:n=>recreated.get(n),update:(n,fn)=>fn(recreated.get(n)),add:t=>recreated.set(t.name,t)})}},{registry:createRegistry(h.dir),globalRegistry:createRegistry(path.join(h.dir,'global-writers')),loadRoutingPolicy:()=>undefined,loadSessions:async()=>h.sessions,loadSources:async()=>['msg_user','msg_correction']});
 await assert.rejects(recreated.get('task_dispatch').execute({...base,prompt:'changed after reload'},{sessionID:'root',agent:'router',progress:async()=>{}}),/remains denied/);
 const other=await h.call({...base,workKey:'unrelated',description:'Independent task',writePaths:['mobile']});assert.equal(reportOf(other),'other');
});
test('only the anchored native failed-run policy code is a provider refusal',async t=>{
 let calls=0;const h=await harness(t,async()=>{
  calls++;if(calls===1) throw new Error('Subagent failed (sessionID: ses_policy): {"code":"misalignment_policy_violation"}');
  return {content:'child quoted misalignment_policy_violation but is ordinary output',metadata:{sessionID:'ses_quote',status:'completed'},output:{sessionID:'ses_quote',status:'completed',output:'misalignment_policy_violation'}};
 });
 await assert.rejects(h.call(base),/misalignment_policy_violation/);
 const recovery={kind:'scope_changed',scope:'narrower read-only scope',inputs:['path:src'],authorization:'Existing authorization remains applicable',explanation:'The requested work is now narrower',reference:'scope-change-1'};
 await h.call({...base,recovery});assert.equal(calls,2);
 const status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);assert.equal(status.owners[0].denial,undefined);
});
test('same work resumes child after transient failure and preserves selected role/model',async t=>{
 const h=await harness(t,async(input,context,sessions,calls)=>{
 const id=input.sessionID??'ses_paused';if(!sessions.some(s=>s.id===id))sessions.push({id,parentID:'root',agent:'builder',directory:'/project',active:false});
 await context.progress({sessionID:id,status:'running'});if(calls.length===1)throw new Error('quota telemetry unavailable');
 return {content:'recovered',metadata:{sessionID:id,status:'completed'},output:{sessionID:id,status:'completed',output:'recovered'}};
 });
 await assert.rejects(h.call(base),/quota telemetry unavailable/);
 await h.registry('/project',async state=>{assert.equal(state.records[0].intentRevision,1);assert.equal(state.records[0].deliveredIntentRevision,undefined);});
 const result=await h.call({...base,model:'openai/gpt-6-sol#medium'});assert.equal(reportOf(result),'recovered');assert.equal(result.output,undefined);assert.equal(h.calls[1].sessionID,'ses_paused');assert.equal(h.calls[1].model,'openai/gpt-6-sol#medium');
 assert.match(h.calls[0].prompt,/Shared user intent/);assert.match(h.calls[1].prompt,/Shared user intent/);assert.equal(h.calls[1].prompt.includes('compact continuation'),false);
 const status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);assert.equal(status.owners.length,1);assert.equal(status.owners[0].state,'completed');
});
test('same child uses compact intent reference only after accepted matching delivery, and refresh resends context',async t=>{
 const h=await harness(t);const first=await h.call({...base,background:true});const id=first.metadata.sessionID;
 await h.call({...base,background:true,sessionID:id});
 assert.match(h.calls[1].prompt,/compact continuation/);assert.match(h.calls[1].prompt,/"taskId":"release"/);assert.match(h.calls[1].prompt,/Next action/);assert.equal(h.calls[1].prompt.includes('Working release'),false);
 await h.call({...base,background:true,sessionID:id,refreshIntent:true});
 assert.match(h.calls[2].prompt,/Shared user intent/);assert.match(h.calls[2].prompt,/Working release/);assert.equal(h.calls[2].prompt.includes('compact continuation'),false);
});
test('child can record an assigned checkpoint before its native call returns',async t=>{
 let h;h=await harness(t,async(input,context,sessions)=>{
  const id=input.sessionID??'ses_checkpoint';if(!sessions.some(s=>s.id===id))sessions.push({id,parentID:'root',agent:'builder',directory:'/project',active:true});
  await context.progress({sessionID:id,status:'running'});
  await h.runtime.outcome({taskId:'release',intentRevision:1,scope:'checkpoint',status:'completed',results:[{id:'backend',status:'passed',mode:'local',evidence:'Checkpoint completed before return'}]},{sessionID:id},async()=> 'recorded');
  return {content:'done',metadata:{sessionID:id,status:'completed'},output:{sessionID:id,status:'completed'}};
 });
 await h.call(base);const current=JSON.parse((await h.call({action:'get',taskId:'release'},'task_intent')).content);
 assert.equal(current.evidence.checks.backend.sessionID,'ses_checkpoint');
});
test('background duplicate is retained, explicit sessionID steers same child',async t=>{
 const h=await harness(t);const first=await h.call({...base,background:true});const id=first.metadata.sessionID;
 const second=await h.call({...base,background:true});assert.match(second.content,/still running/);assert.equal(h.calls.length,1);
 await h.call({...base,background:true,sessionID:id});assert.equal(h.calls.length,2);assert.equal(h.calls[1].sessionID,id);
});
test('concurrent coordinators reserve one owner even with different work keys',async t=>{
 const h=await harness(t);const input={...base,agent:'coordinator',operation:'coordinate',requiredCapabilities:['delegate'],background:true};
 const results=await Promise.allSettled([h.call({...input,workKey:'first'}),h.call({...input,workKey:'replacement'})]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(h.calls.length,1);
});
test('prefixed coordinator shares duplicate ownership guard and old child IDs stay exact',async t=>{
 const h=await harness(t);const original=h.ctx.agent.list;
 h.ctx.agent.list=async()=>({data:(await original()).data.flatMap(a=>a.id==='coordinator'||a.id==='builder'?[a,{...a,id:`harness-${a.id}`}]:[a])});
 const input={...base,agent:'harness-coordinator',operation:'coordinate',requiredCapabilities:['delegate'],background:true,writePaths:[]};
 await h.call(input);
 await assert.rejects(h.call({...input,agent:'coordinator',workKey:'replacement'}),/coordinator.*already|ownership already/);
 h.sessions.push({id:'old-child',parentID:'root',agent:'builder',directory:'/project',active:false});
 await assert.rejects(h.call({...base,agent:'harness-builder',sessionID:'old-child'}),/same role and a direct child/);
});
test('writers have disjoint ownership; deployment waits for existing writers',async t=>{
 const h=await harness(t);await h.call({...base,background:true});
 await assert.rejects(h.call({...base,workKey:'again',writePaths:['backend/api']}),error=>/overlapping/.test(error.message)&&error.message.includes('owned by ses_1')&&error.message.includes('requested paths: /project/backend/api')&&error.message.includes('conflicting paths: /project/backend'));
 await h.call({...base,workKey:'mobile',writePaths:['mobile'],background:true});
 await assert.rejects(h.call({...base,workKey:'deploy',operation:'deploy',requiredCapabilities:['shell']}),/overlapping/);
 h.sessions.filter(s=>s.id!=='root').forEach(s=>s.active=false);
 await h.call({...base,workKey:'deploy',operation:'deploy',requiredCapabilities:['shell'],background:true});
 await assert.rejects(h.call({...base,workKey:'another-deploy',operation:'deploy',requiredCapabilities:['shell']}),/overlapping/);
});
test('publish coordinates explicit narrow frozen scopes without becoming deploy',async t=>{
 const revision='a'.repeat(40);
 const h=await harness(t);await h.call({...base,background:true});
 const publish={...base,workKey:'publish-release',operation:'publish',requiredCapabilities:['shell'],writePaths:['artifacts/release.json'],publication:{revision,checkout:'.worktrees/pub'}};
 const {background,...defaulted}=publish;
 const result=await h.call(defaulted);
 assert.equal(reportOf(result),'OK');assert.equal(h.calls.at(-1).background,true);
 assert.match(h.calls.at(-1).prompt,new RegExp(`frozen commit ${revision}`));assert.match(h.calls.at(-1).prompt,/never HEAD/);assert.match(h.calls.at(-1).prompt,/non-force push/);
 await h.registry('/project',async state=>{
  const record=state.records.find(item=>item.workKey==='publish-release');
  assert.deepEqual(record.writePaths,['artifacts/release.json','.worktrees/pub','.git']);assert.deepEqual(record.publication,{revision,checkout:'.worktrees/pub'});
 });
 const summary=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 assert.deepEqual(summary.owners.find(owner=>owner.workKey==='publish-release').publication,{revision,checkout:'.worktrees/pub'});
 const identity=result.metadata.sessionID;
 await h.call({...publish,sessionID:identity,publication:{revision:'b'.repeat(64),checkout:'.worktrees/pub'},background:true});
 assert.equal(h.calls.at(-1).sessionID,identity);
 await h.registry('/project',async state=>{
  const record=state.records.find(item=>item.workKey==='publish-release');
  assert.equal(record.childID,identity);assert.equal(record.admissionGeneration,2);assert.deepEqual(record.publication,{revision:'b'.repeat(64),checkout:'.worktrees/pub'});
 });
 await h.call({...base,workKey:'publish-release',sessionID:identity,operation:'verify',requiredCapabilities:['shell'],writePaths:['artifacts/release.json'],background:true});
 await h.registry('/project',async state=>assert.equal(state.records.find(item=>item.workKey==='publish-release').publication,undefined));
 for (const [index,candidate] of [undefined,[],['artifacts/*'],[''],[' \t'],['artifact\nname']].entries()) await assert.rejects(h.call({...publish,workKey:`bad-${index}`,writePaths:candidate}),/publish requires explicit non-empty writePaths|literal paths/);
 for (const [index,publication] of [undefined,{revision:'abc',checkout:'.worktrees/pub'},{revision:42,checkout:'.worktrees/pub'},{revision,checkout:'.worktrees/pub',extra:true},{revision}].entries()) await assert.rejects(h.call({...publish,workKey:`revision-${index}`,publication}),/publication\.revision|full frozen commit OID|publication\.checkout/);
 await assert.rejects(h.call({...base,workKey:'nonpublish-publication',publication:{revision}}),/only valid for publish/);
});
test('publish blocks only overlapping Git metadata and target scopes',async t=>{
 const h=await harness(t);await h.call({...base,workKey:'git-metadata',writePaths:['.git'],background:true});
 await assert.rejects(h.call({...base,workKey:'publish-git',operation:'publish',requiredCapabilities:['shell'],writePaths:['.git/refs/heads/main','artifacts/release.json'],publication:{revision:'c'.repeat(40),checkout:'.worktrees/pub'}}),/overlapping/);
});
test('publish fails closed when Git scope discovery is unavailable or escapes the workspace',async t=>{
 const publication={revision:'d'.repeat(40),checkout:'.worktrees/pub'};
 for (const resolvePublicationScope of [async()=>{throw new Error('private git failure');},async()=>({checkout:'.worktrees/pub',commonGit:'../outside'})]) {
  const h=await harness(t,undefined,undefined,{resolvePublicationScope});
  await assert.rejects(h.call({...base,workKey:`scope-${Math.random()}`,operation:'publish',requiredCapabilities:['shell'],writePaths:['artifacts/release.json'],publication}),/publish Git scope discovery is unavailable or outside the workspace/);
 }
});
test('real publication scope discovery finds a linked worktree common Git directory',async t=>{
 const directory=await fsp.mkdtemp(path.join(os.tmpdir(),'publish-scope-'));t.after(()=>fsp.rm(directory,{recursive:true,force:true}));
 const run=promisify(execFile);
 await run('git',['init',directory]);await run('git',['-C',directory,'config','user.email','test@example.invalid']);await run('git',['-C',directory,'config','user.name','Test']);
 await fsp.writeFile(path.join(directory,'seed.txt'),'seed\n');await run('git',['-C',directory,'add','seed.txt']);await run('git',['-C',directory,'commit','-m','seed']);
 const checkout=path.join(directory,'publish');await run('git',['-C',directory,'worktree','add','-b','publish-scope-branch',checkout]);
 assert.deepEqual(await resolvePublicationScope({workspace:directory,checkout:'publish'}),{checkout:'publish',commonGit:'.git'});
});
test('continuation path retention keeps admitted scope across operations without widening read-only or deploy ownership',async t=>{
 const h=await harness(t);const inspect=(await h.call({...base,background:true})).metadata.sessionID;
 h.sessions.push({id:'active-writer',parentID:'root',agent:'builder',directory:'/project',active:true});
 await h.registry('/project',async(state,save)=>{Object.assign(state.records[0],{operation:'inspect',writePaths:[]});state.records.push({key:'other-writer',rootID:'root',parentID:'root',childID:'active-writer',taskId:'other',workKey:'writer',agent:'builder',writePaths:['backend'],state:'running'});await save();});
 await assert.rejects(h.call({...base,sessionID:inspect,background:true,writePaths:undefined}),/empty read-only scope requires explicit non-empty writePaths/);

 const deploy=await harness(t);const implement=(await deploy.call({...base,background:true})).metadata.sessionID;
 await deploy.call({...base,sessionID:implement,background:true,writePaths:['backend/api']});
 await deploy.registry('/project',async state=>assert.deepEqual(state.records[0].writePaths,['backend/api']));
 deploy.sessions.push({id:'mobile-writer',parentID:'root',agent:'builder',directory:'/project',active:true});
 await deploy.registry('/project',async(state,save)=>{state.records.push({key:'mobile-writer',rootID:'root',parentID:'root',childID:'mobile-writer',taskId:'mobile',workKey:'writer',agent:'builder',writePaths:['mobile'],state:'running'});await save();});
 await deploy.call({...base,sessionID:implement,operation:'verify',requiredCapabilities:['shell'],background:true,writePaths:undefined});
 await deploy.registry('/project',async state=>assert.deepEqual(state.records[0].writePaths,['backend/api']));
 await assert.rejects(deploy.call({...base,sessionID:implement,operation:'deploy',requiredCapabilities:['shell'],background:true,writePaths:undefined}),/overlapping/);
});
test('same-child continuations retain narrow paths for explicit and implicit operation changes',async t=>{
 const h=await harness(t);const child=(await h.call({...base,background:true})).metadata.sessionID;
 h.sessions.push({id:'mobile-writer',parentID:'root',agent:'builder',directory:'/project',active:true});
 await h.registry('/project',async(state,save)=>{state.records.push({key:'mobile-writer',rootID:'root',parentID:'root',childID:'mobile-writer',taskId:'mobile',workKey:'writer',agent:'builder',writePaths:['mobile'],state:'running'});await save();});
 await h.call({...base,sessionID:child,operation:'inspect',requiredCapabilities:['shell'],background:true,writePaths:undefined});
 await h.registry('/project',async state=>assert.deepEqual(state.records[0].writePaths,['backend']));
 h.sessions.find(session=>session.id===child).active=false;
 const retained=await h.call({...base,operation:'verify',requiredCapabilities:['shell'],background:true,writePaths:undefined});
 assert.equal(reportOf(retained),'OK');assert.equal(h.calls.at(-1).sessionID,child);
 await assert.rejects(h.call({...base,sessionID:child,operation:'verify',requiredCapabilities:['shell'],background:true,writePaths:[]}),/requires explicit non-empty writePaths/);
});
test('an edit-capable inspect continuation cannot widen an empty read-only scope by omission',async t=>{
 const h=await harness(t);const child=(await h.call({...base,background:true})).metadata.sessionID;
 await h.registry('/project',async(state,save)=>{Object.assign(state.records[0],{operation:'inspect',writePaths:[]});await save();});
 await assert.rejects(h.call({...base,sessionID:child,operation:'inspect',requiredCapabilities:['shell'],background:true,writePaths:undefined}),/empty read-only scope requires explicit non-empty writePaths/);
 await h.registry('/project',async(state,save)=>{delete state.records[0].writePaths;await save();});
 await assert.rejects(h.call({...base,sessionID:child,operation:'inspect',requiredCapabilities:['shell'],background:true,writePaths:undefined}),/legacy continuation without a recorded write scope requires explicit non-empty writePaths/);
});
test('legacy child continuations without a record must declare non-empty writer paths',async t=>{
 const h=await harness(t);h.sessions.push({id:'legacy-child',parentID:'root',agent:'builder',directory:'/project',active:false});
 for (const writePaths of [undefined,[]]) await assert.rejects(h.call({...base,sessionID:'legacy-child',operation:'inspect',requiredCapabilities:['shell'],background:true,writePaths}),/legacy continuation without a recorded write scope requires explicit non-empty writePaths/);
});
test('legacy active workers block new writers; direct-child adoption preserves ownership',async t=>{
 const h=await harness(t);h.sessions.push({id:'legacy',parentID:'root',agent:'builder',directory:'/project',active:true});
 await assert.rejects(h.call(base),/untracked worker/);await h.call({...base,sessionID:'legacy',background:true});assert.equal(h.calls[0].sessionID,'legacy');
 await assert.rejects(h.call({...base,workKey:'changed',sessionID:'legacy'}),/retain that ownership identity/);
});
test('ownership survives plugin recreation and failed parents with active descendants',async t=>{
 const h=await harness(t);await h.call({...base,background:true});
 const recreated=new Map([['subagent',{...h.rawNative}]]);
 await installTaskDispatch({...h.ctx,tool:{transform:async fn=>fn({get:n=>recreated.get(n),update:(n,fn)=>fn(recreated.get(n)),add:t=>recreated.set(t.name,t)})}},{registry:createRegistry(h.dir),globalRegistry:createRegistry(path.join(h.dir,'global-writers')),loadRoutingPolicy:()=>undefined,loadSessions:async()=>h.sessions});
 const content=JSON.parse((await recreated.get('task_dispatch_status').execute({},{sessionID:'root'})).content);assert.equal(content.owners[0].childID,'ses_1');
 h.sessions[1].active=false;h.sessions.push({id:'grandchild',parentID:'ses_1',agent:'builder',directory:'/project',active:true});
 await assert.rejects(h.call({...base,workKey:'replacement'}),/overlapping/);
});

test('registry serializes independent processes and preserves each update',async t=>{
 const h=await harness(t);const execute=promisify(execFile);const moduleURL=new URL('../plugins/v2/dispatch-registry.mjs',import.meta.url).href;
 const source=`import {createRegistry} from ${JSON.stringify(moduleURL)}; await createRegistry(process.argv[1])('/project',async(s,save)=>{const n=s.counter??0;await new Promise(r=>setTimeout(r,30));s.counter=n+1;await save();});`;
 await Promise.all(Array.from({length:3},()=>execute(process.execPath,['--input-type=module','-e',source,h.dir])));
 await h.registry('/project',async state=>assert.equal(state.counter,3));
});
test('kernel flock keeps a held registry exclusive and releases it when its process dies',async t=>{
 const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'dispatch-flock-'));t.after(()=>fsp.rm(dir,{recursive:true,force:true}));
 const registry=createRegistry(dir);let release,entered=false;let started;
 const ready=new Promise(resolve=>{started=resolve;});
 const first=registry('/project',async()=>{started();await new Promise(resolve=>{release=resolve;});});
 await ready;
 const second=registry('/project',async()=>{entered=true;});
 await new Promise(resolve=>setTimeout(resolve,100));assert.equal(entered,false,'a second file description must not enter while the first callback owns flock');
 release();await first;await second;assert.equal(entered,true);
 const moduleURL=new URL('../plugins/v2/dispatch-registry.mjs',import.meta.url).href;
 const source=`import {createRegistry} from ${JSON.stringify(moduleURL)}; await createRegistry(process.argv[1])('/dead-owner',async()=>{console.log('locked');await new Promise(()=>{});});`;
 const child=spawn(process.execPath,['--input-type=module','-e',source,dir],{stdio:['ignore','pipe','pipe']});
 await new Promise((resolve,reject)=>{child.stdout.once('data',data=>data.toString().includes('locked')?resolve():reject(new Error('child did not acquire registry')));child.once('error',reject);});
 child.kill('SIGKILL');await new Promise(resolve=>child.once('close',resolve));
 let recovered=false;await registry('/dead-owner',async()=>{recovered=true;});assert.equal(recovered,true);
});
test('dead admission owner is recovered without replacing a known child',async t=>{
 const h=await harness(t);await h.call({...base,background:true});
 await h.registry('/project',async(state,save)=>{Object.assign(state.records[0],{inFlight:'abandoned',ownerPid:999999,state:'starting'});await save();});
 const answer=await h.call({...base,background:true});assert.match(answer.content,/still running/);assert.equal(h.calls.length,1);
 await h.registry('/project',async state=>assert.equal(state.records[0].inFlight,null));
});

test('edit-capable inspect workers cannot bypass writer ownership', async t => {
 const h=await harness(t);await h.call({...base,background:true});
 for(const tool of ['task_dispatch','subagent']) await assert.rejects(h.call({...base,workKey:'hidden-writer',operation:'inspect',requiredCapabilities:[],writePaths:undefined,prompt:'Inspect then edit backend/file.js'},tool),/overlapping/);
 assert.equal(h.calls.length,1);
});

test('paused coordinator retains ownership while descendants are active', async t => {
 const h=await harness(t);const input={...base,agent:'coordinator',operation:'coordinate',requiredCapabilities:['delegate'],background:true};
 const first=await h.call(input);const id=first.metadata.sessionID;
 h.sessions.find(s=>s.id===id).active=false;
 h.sessions.push({id:'leaf',parentID:id,agent:'builder',directory:'/project',active:true});
 await assert.rejects(h.call({...input,workKey:'replacement'}),/coordinator.*already/);
 assert.equal(h.calls.length,1);
});

test('grandchild contention identifies resumable coordinator without cross-parent adoption', async t => {
 const h=await harness(t);
 h.sessions.push({id:'coordinator',parentID:'root',agent:'coordinator',directory:'/project',active:true},{id:'legacy-leaf',parentID:'coordinator',agent:'builder',directory:'/project',active:true});
 await assert.rejects(h.call(base), e=>/untracked worker/.test(e.message)&&e.message.includes('"sessionID":"coordinator"')&&e.message.includes('resume_direct_child'));
 await assert.rejects(h.call({...base,sessionID:'legacy-leaf'}),/direct child/);
 const status=JSON.parse((await h.call({},'task_dispatch_status')).content);
 const leaf=status.workspaceActive.find(s=>s.id==='legacy-leaf');assert.equal(leaf.sessionID,'coordinator');assert.equal(leaf.parentID,'coordinator');
 assert.equal(h.calls.length,0);
});
test('workspace status exposes foreign-tree contention without offering adoption', async t => {
 const h=await harness(t);h.sessions.push({id:'foreign-root',agent:'router',directory:'/project',active:false},{id:'foreign-leaf',parentID:'foreign-root',agent:'builder',directory:'/project',active:true});
 const status=JSON.parse((await h.call({},'task_dispatch_status')).content);
 const leaf=status.workspaceActive.find(s=>s.id==='foreign-leaf');assert.equal(leaf.action,'wait_for_other_parent');assert.equal(leaf.sessionID,undefined);
});

test('new handoffs receive shared context; unknown check ids fall back with a warning',async t=>{
 const h=await harness(t);
 await h.call(base);assert.match(h.calls[0].prompt,/Shared user intent/);assert.match(h.calls[0].prompt,/Working release/);assert.equal(h.calls[0].background,false);
 const fallback=await h.call({...base,workKey:'other',writePaths:['other'],checkIds:['unknown']});
 assert.match(fallback.content,/Intent warning \(handoff proceeded\): dropped unknown checkIds \["unknown"\]; no valid checkIds; assigned all current checks \["backend"\]/);
 assert.match(h.calls[1].prompt,/"relevantChecks":\[\{"id":"backend"/);
});
test('root correction parks old child and explicit same-child continuation rebinds it',async t=>{
 const h=await harness(t);const first=await h.call({...base,background:true});const id=first.metadata.sessionID;
 await assert.rejects(h.call({action:'set',taskId:'release',expectedRevision:1,intent:{...intent,target:'Physical phone',sourceMessageIDs:['msg_correction']}},'task_intent',id),/only the root/);
 await h.call({action:'set',taskId:'release',expectedRevision:1,intent:{...intent,target:'Physical phone',sourceMessageIDs:['msg_correction']}},'task_intent');
 await assert.rejects(h.hooks.get('model.request')({sessionID:id}),/rebind_same_child/);
 const status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];
 assert.equal(status.needsRebind,true);assert.deepEqual(status.rebind,{action:'rebind_same_child',parentID:'root',childID:id,taskId:'release',workKey:'backend',agent:'builder',operation:'implement',writePaths:['backend'],previousIntentRevision:1,intentRevision:2,availableCheckIds:['backend'],advice:'The recorded parent must explicitly call task_dispatch with this sessionID, taskId/workKey, agent, operation, current intentRevision, and selected current checkIds. Omit writePaths to retain these paths; explicit paths remain subject to ownership checks. This does not authorize execution.'});
 assert.equal(h.calls.length,1,'status reads recovery state without native inference');
 await assert.rejects(h.call({...base,sessionID:id}),/revision/i);
 await assert.rejects(h.call({...base,intentRevision:2}),/explicitly resume/);
 h.sessions.push({id:'other-parent',parentID:'root',agent:'router',directory:'/project',active:true});
 await assert.rejects(h.call({...base,intentRevision:2,sessionID:id},'task_dispatch','other-parent'),/direct child/);
 await assert.rejects(h.call({...base,intentRevision:2,sessionID:id,background:true}),/still active on a superseded revision/);
 await h.registry('/project',async state=>assert.equal(state.records[0].intentRevision,1));
 await assert.rejects(h.hooks.get('model.request')({sessionID:id}),/rebind_same_child/);
 h.sessions.find(session=>session.id===id).active=false;
 await h.call({...base,intentRevision:2,sessionID:id,background:true,writePaths:undefined});
 await h.registry('/project',async state=>{assert.equal(state.records[0].childID,id);assert.deepEqual(state.records[0].writePaths,['backend']);assert.equal(state.records[0].intentRevision,2);});
 await h.hooks.get('model.request')({sessionID:id});assert.equal(h.calls[1].sessionID,id);assert.match(h.calls[1].prompt,/Physical phone/);
 await h.call({...base,intentRevision:2,sessionID:id,background:true,writePaths:undefined});
 await h.registry('/project',async state=>assert.deepEqual(state.records[0].writePaths,['backend']));
 await h.call({...base,intentRevision:2,sessionID:id,background:true,writePaths:['backend/api']});
 await h.registry('/project',async state=>assert.deepEqual(state.records[0].writePaths,['backend/api']));
});
test('failed corrected delivery restores the prior child binding',async t=>{
 const h=await harness(t,async(input,context,sessions,calls)=>{
  const id=input.sessionID??'rebind-failure';let child=sessions.find(session=>session.id===id);
  if(!child){child={id,parentID:context.sessionID,agent:input.agent,directory:'/project',active:false};sessions.push(child);}
  await context.progress({sessionID:id,status:'running'});if(calls.length===2)throw new Error('native delivery failed');
  return {content:'OK',metadata:{sessionID:id,status:'completed'},output:{sessionID:id,status:'completed'}};
 });
 const id=(await h.call(base)).metadata.sessionID;
 await h.call({action:'set',taskId:'release',expectedRevision:1,intent:{...intent,target:'Corrected target',sourceMessageIDs:['msg_correction']}},'task_intent');
 await assert.rejects(h.call({...base,intentRevision:2,sessionID:id}),/native delivery failed/);
 await h.registry('/project',async state=>{assert.equal(state.records[0].intentRevision,1);assert.deepEqual(state.records[0].checkIds,['backend']);});
 await assert.rejects(h.hooks.get('model.request')({sessionID:id}),/rebind_same_child/);
});
test('changed checks resend full intent to the same child',async t=>{
 const h=await harness(t);const id=(await h.call({...base,background:true})).metadata.sessionID;
 await h.call({...base,background:true,sessionID:id,checkIds:['backend']});assert.match(h.calls[1].prompt,/compact continuation/);
 await h.call({action:'set',taskId:'release',expectedRevision:1,intent:{...intent,checks:[...intent.checks,{id:'review',description:'Review the diff',mode:'synthetic'}],sourceMessageIDs:['msg_correction']}},'task_intent');
 h.sessions.find(session=>session.id===id).active=false;
 await h.call({...base,intentRevision:2,checkIds:['review'],background:true,sessionID:id});
 assert.match(h.calls[2].prompt,/Shared user intent/);assert.match(h.calls[2].prompt,/"id":"review"/);assert.equal(h.calls[2].prompt.includes('compact continuation'),false);
});
test('source attribution rejects foreign or outdated user IDs; status exposes shared evidence',async t=>{
 const h=await harness(t);
 for(const ids of [['msg_foreign'],['msg_user']])await assert.rejects(h.call({action:'set',taskId:'release',expectedRevision:1,intent:{...intent,sourceMessageIDs:ids}},'task_intent'),/source|latest/);
 const r=await h.call({action:'get',taskId:'release'},'task_intent');assert.deepEqual(JSON.parse(r.content).sourceMessageIDs,['msg_user','msg_correction']);
});
test('outcome revision, assigned checks, and active-work completion are enforced',async t=>{
 const h=await harness(t);const first=await h.call({...base,background:true});const id=first.metadata.sessionID;
 const args={taskId:'release',intentRevision:1,scope:'checkpoint',status:'completed',results:[{id:'backend',status:'passed',mode:'local',evidence:'Actual endpoint returned 200'}]};
 await h.runtime.outcome(args,{sessionID:id},async contract=>{assert.equal(contract.goal,'Working release');return 'recorded';});
 const current=JSON.parse((await h.call({action:'get',taskId:'release'},'task_intent')).content);assert.equal(current.evidence.checks.backend.sessionID,id);
 await assert.rejects(h.runtime.outcome({...args,intentRevision:0},{sessionID:id},()=>{}),/current intentRevision/);
 await assert.rejects(h.runtime.outcome({...args,scope:'task'},{sessionID:id},()=>{}),/only the root/);
 await assert.rejects(h.runtime.outcome({...args,results:[{...args.results[0],mode:'synthetic'}]},{sessionID:id},()=>{}),/verification mode/);
 await assert.rejects(h.runtime.outcome({...args,scope:'task'},{sessionID:'root'},()=>{}),/active workers/);
});


test('real outcome tool uses shared acceptance instead of an independent child contract',async t=>{
 const h=await harness(t);const tools=new Map([['subagent',{...h.rawNative}]]);const records=[];
 const plugin=createV2TaskOutcomes({dispatchOptions:{registry:h.registry,loadSessions:async()=>h.sessions,loadSources:async()=>['msg_user']},append:async r=>records.push(r)});
 const ctx={...h.ctx,event:{subscribe:()=>({async *[Symbol.asyncIterator](){}})},tool:{transform:async fn=>fn({get:n=>tools.get(n),update:(n,fn)=>fn(tools.get(n)),add:t=>tools.set(t.name,t)})}};
 const cleanup=await plugin.setup(ctx);t.after(cleanup);
 const execute=args=>tools.get('task_outcome').execute(args,{sessionID:'root',agent:'router'});
 await assert.rejects(execute({taskId:'release',intentRevision:1,scope:'task',status:'completed',results:[]}),/every contracted/);
 await execute({taskId:'release',intentRevision:1,scope:'task',status:'completed',results:[{id:'backend',mode:'local',status:'passed',evidence:'Verified local endpoint'}]});
 assert.equal(records.length,1);
 await h.call({action:'set',taskId:'release',expectedRevision:1,intent:{...intent,target:'Physical phone',sourceMessageIDs:['msg_correction']}},'task_intent');
 await assert.rejects(execute({taskId:'release',intentRevision:1,scope:'task',status:'completed',results:[{id:'backend',mode:'local',status:'passed',evidence:'Old result'}]}),/current intentRevision/);
 assert.equal(records.length,1);
});

test('worker reasoning and response phases are visible without forwarding content', async () => {
 const queue=[];let wake,closed=false;
 const stream={async *[Symbol.asyncIterator](){while(!closed){if(!queue.length)await new Promise(r=>{wake=r;});while(queue.length)yield queue.shift();}}};
 const updates=[];const tracker=createWorkerProgress({event:{subscribe:()=>stream}},{minInterval:0});
 const handle=tracker.attach(async value=>updates.push(value));await handle.native({sessionID:'ses_worker'});
 async function emit(type,sessionID='ses_worker') {queue.push({type,data:{sessionID,text:'SECRET',delta:'SECRET',id:'part'}});wake?.();await new Promise(r=>setTimeout(r,5));}
 await emit('session.reasoning.started');assert.equal(updates.at(-1).workerProgress.phase,'reasoning');assert.equal(updates.at(-1).summary[0].state.title,'Reasoning');
 const count=updates.length;await emit('session.reasoning.delta');await emit('session.text.started','ses_other');assert.equal(updates.length,count);
 await emit('session.reasoning.ended');assert.equal(updates.at(-1).workerProgress.phase,undefined);
 await emit('session.text.started');assert.equal(updates.at(-1).toolCalls[0].tool,'responding');
 await emit('session.text.ended');assert.equal(updates.at(-1).workerProgress.phase,undefined);
 assert.equal(JSON.stringify(updates).includes('SECRET'),false);
 handle.close();const before=updates.length;await emit('session.text.started');assert.equal(updates.length,before);
 tracker.dispose();closed=true;wake?.();
});

test('convergence advises without blocking, preserves result, ignores polling and resets on receipts', async t => {
 const h=await harness(t);
 await h.call(base);
 await h.call({...base,sessionID:'ses_1'});
 const third=await h.call({...base,sessionID:'ses_1'});
 assert.equal(third.metadata.convergence.admissionsWithoutReceiptChange,3);
 assert.equal(reportOf(third),'OK');
 assert.match(h.calls.at(-1).prompt,/Convergence advisory/);
 for(let i=0;i<4;i++) await h.call({taskId:'release'},'task_dispatch_status');
 let status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal(status.owners[0].convergence.admissionsWithoutReceiptChange,3);
 h.sessions.find(s=>s.id==='ses_1').active=true;
 await h.call(base);
 assert.equal(h.calls.length,3);
 h.sessions.find(s=>s.id==='ses_1').active=false;
 const receipt={taskId:'release',intentRevision:1,scope:'checkpoint',status:'completed',results:[{id:'backend',status:'passed',mode:'local',evidence:'Verified'}]};
 await h.runtime.outcome(receipt,{sessionID:'ses_1'},async()=> 'recorded');
 assert.equal((await h.call({...base,sessionID:'ses_1'})).metadata.convergence,undefined);
 await h.runtime.outcome({...receipt,results:[{...receipt.results[0],evidence:'Same proof reworded'}]},{sessionID:'ses_1'},async()=> 'recorded');
 await h.call({...base,sessionID:'ses_1'});
 assert.equal((await h.call({...base,sessionID:'ses_1'})).metadata.convergence.admissionsWithoutReceiptChange,3);
});

test('user actions surface by current task binding and clear on continued checkpoint',async t=>{
 const h=await harness(t);await h.call(base);
 const args={taskId:'release',intentRevision:1,scope:'checkpoint',status:'blocked',progressState:'needs_user_action',blocker:{kind:'environment',evidence:'Device needs physical test',nextAction:'Press Play once'}};
 await h.runtime.outcome(args,{sessionID:'ses_1'},async()=> 'recorded');
 const read=async()=>JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal((await read()).userActions[0].nextAction,'Press Play once');
 await h.runtime.outcome({taskId:'release',intentRevision:1,scope:'checkpoint',status:'in_progress'},{sessionID:'ses_1'},async()=> 'recorded');
 assert.deepEqual((await read()).userActions,[]);
});

test('sustained work defaults to native background and retains ownership on duplicate', async t => {
 const h=await harness(t);const input={...base,background:undefined,checkpoint:{objective:'Capture the current failure',expectedEvidence:'One retained exception'}};
 const result=await h.call(input);assert.equal(h.calls[0].background,true);assert.equal(result.metadata.status,'running');
 assert.match(h.calls[0].prompt,/One retained exception/);
 await h.call(input);assert.equal(h.calls.length,1);
 const status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal(status.owners[0].workCheckpoint.preparedSteps,0);
});

test('context checkpoint is cooperative, durable and excludes unrelated or legacy owners', async t => {
 const h=await harness(t);const id=(await h.call({...base,background:true})).metadata.sessionID;
 const context=()=>({sessionID:id,system:[],messages:[{role:'user',content:[{type:'text',text:'go'}]}]});
 for(let n=0;n<29;n++){const e=context();await h.hooks.get('context')(e);assert.equal(e.system.length,0);assert.equal(e.messages.length,1);}
 const e=context();await h.hooks.get('context')(e);assert.deepEqual(e.system,[]);
 assert.equal(e.messages.at(-1).role,'user');assert.match(e.messages.at(-1).content[0].text,/Progress checkpoint due/);
 assert.equal(h.calls.length,1);assert.equal(h.sessions.find(s=>s.id===id).active,true);
 const unrelated={sessionID:'root',system:[],messages:[]};await h.hooks.get('context')(unrelated);assert.deepEqual([unrelated.system,unrelated.messages],[[],[]]);
 const status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal(status.owners[0].workCheckpoint.due,true);assert.equal(status.owners[0].workCheckpoint.preparedSteps,30);
 await h.call({...base,background:true,sessionID:id});const resumed=context();await h.hooks.get('context')(resumed);assert.deepEqual(resumed.system,[]);assert.equal(resumed.messages.length,1);
});

test('accepted outcomes record durable semantic evidence; rejected outcomes do not', async t => {
 const h=await harness(t);await h.call(base);
 const receipt={taskId:'release',intentRevision:1,scope:'checkpoint',status:'in_progress',progressEvidence:{failureKey:'observer-closed',kind:'reproduced',reference:'receipts/replay-1'}};
 await assert.rejects(h.runtime.outcome(receipt,{sessionID:'ses_1'},async()=>{throw new Error('receipt rejected');}),/receipt rejected/);
 let status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal(status.owners[0].convergence,undefined);
 await h.runtime.outcome(receipt,{sessionID:'ses_1'},async()=> 'recorded');
 await h.call({...base,sessionID:'ses_1'});await h.call({...base,sessionID:'ses_1'});
 status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal(status.owners[0].convergence,undefined);
 const third=await h.call({...base,sessionID:'ses_1'});assert.equal(third.metadata.convergence.semanticNoProgressContinuations,2);
});

test('attempt readiness and capture survive registry reload; invalid outcomes cannot alter them',async t=>{
 const h=await harness(t);await h.call(base);const now=Date.now();
 const receipt={taskId:'release',intentRevision:1,scope:'checkpoint',status:'blocked',progressState:'needs_user_action',blocker:{kind:'environment',evidence:'Ready for device action',nextAction:'Press Play once'},attempt:{id:'attempt-1',phase:'ready',expectedSignal:'First receiver event',receipt:'receipts/attempt-1',observedAt:now,expiresAt:now+60000,readiness:{receiver:true,observer:true,recorder:true}}};
 await h.runtime.outcome(receipt,{sessionID:'ses_1'},async()=> 'recorded');
 const status=()=>h.call({taskId:'release'},'task_dispatch_status').then(r=>JSON.parse(r.content));
 assert.equal((await status()).owners[0].verificationAttempt.phase,'ready');
 const capture={...receipt,status:'in_progress',progressState:'working',blocker:undefined,attempt:{id:'attempt-1',phase:'captured',observedAt:now,evidence:'Event retained'}};
 await assert.rejects(h.runtime.outcome(capture,{sessionID:'ses_1'},async()=>{throw new Error('failed append');}),/failed append/);
 assert.equal((await status()).owners[0].verificationAttempt.phase,'ready');
 await h.runtime.outcome(capture,{sessionID:'ses_1'},async()=> 'recorded');
 assert.equal((await status()).owners[0].verificationAttempt.phase,'captured');assert.deepEqual((await status()).userActions,[]);
 await assert.rejects(h.runtime.outcome({...receipt,attempt:{...receipt.attempt,id:'other',readiness:{receiver:true,observer:true,recorder:false}}},{sessionID:'ses_1'},async()=> 'should not record'),/readiness/);
});

test('dispatch supplies configured model on continuation and preserves explicit override',async t=>{
 const h=await harness(t);const list=h.ctx.agent.list;h.ctx.agent.list=async()=>({data:(await list()).data.map(a=>a.id==='builder'?{...a,model:{providerID:'demo',id:'balanced',variant:'medium'}}:a)});
 await h.call({...base,background:false});const id=h.calls[0].sessionID??'ses_1';
 await h.call({...base,sessionID:id,background:false});assert.equal(h.calls.at(-1).model,'demo/balanced#medium');
 await h.call({...base,sessionID:id,background:false,model:'demo/strong#high'});
 await h.call({...base,sessionID:id,background:false});assert.equal(h.calls.at(-1).model,'demo/strong#high');
});
test('an explicit completed idle continuation can reassess only to a catalog-supported medium effort',async t=>{
 const h=await harness(t,undefined,undefined,{loadQuota:async()=>({catalog:[{providerID:'anthropic',id:'sonnet',variants:[{id:'high'},{id:'medium'}]}]})});
 const list=h.ctx.agent.list;h.ctx.agent.list=async()=>({data:(await list()).data.map(a=>a.id==='builder'?{...a,model:'anthropic/sonnet#high'}:a)});
 const first=await h.call({...base,background:false,routing:{complexity:'standard',risk:'normal'}});
 await h.call({...base,background:false,sessionID:first.metadata.sessionID,continuationEffort:'reassess',routing:{complexity:'standard',risk:'normal'}});
 assert.equal(h.calls.at(-1).sessionID,first.metadata.sessionID);assert.equal(h.calls.at(-1).model,'anthropic/sonnet#medium');
 await h.registry('/project',async state=>{
  const routing=state.records[0].routing;
  assert.equal(routing.source,'safe_checkpoint_effort');assert.equal(routing.effortDecision.reason,'same_model_medium_supported');
 });
});
test('effort reassessment retains high when the completed direct child still has an active descendant',async t=>{
 const h=await harness(t,undefined,undefined,{loadQuota:async()=>({catalog:[{providerID:'anthropic',id:'sonnet',variants:[{id:'high'},{id:'medium'}]}]})});
 const list=h.ctx.agent.list;h.ctx.agent.list=async()=>({data:(await list()).data.map(a=>a.id==='builder'?{...a,model:'anthropic/sonnet#high'}:a)});
 const first=await h.call({...base,background:false,routing:{complexity:'standard',risk:'normal'}});
 h.sessions.push({id:'active-descendant',parentID:first.metadata.sessionID,agent:'scout',directory:'/project',active:true});
 await h.call({...base,background:false,sessionID:first.metadata.sessionID,continuationEffort:'reassess',routing:{complexity:'standard',risk:'normal'}});
 assert.equal(h.calls.at(-1).model,'anthropic/sonnet#high');
 await h.registry('/project',async state=>assert.equal(state.records[0].routing.effortDecision.reason,'not_completed_idle_boundary'));
});
test('historical transcript refuses dispatch and model inference with canonical recovery',async t=>{
 const h=await harness(t);h.sessions[0].canonicalSessionID='canonical';
 await assert.rejects(h.call(base),/canonical/);assert.equal(h.calls.length,0);
 await assert.rejects(h.hooks.get('model.request')({sessionID:'root'}),/canonical/);
});
test('cumulative review persists across continuations and accepts evidence without human approval',async t=>{
 const h=await harness(t);await h.call({...base,background:false});
 await h.registry('/project',async(state,save)=>{state.records[0].workAccounting={preparedSteps:240,continuations:12,reviewBaseline:{preparedSteps:0,continuations:0}};await save();});
 let before;await h.registry('/project',async state=>{before=JSON.stringify(state);});
 const status=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 assert.deepEqual(status.owners[0].nextDispatch.workReview,{requiredWhenIdle:true,laneDue:true,taskDue:true,requiredFields:['hypothesis','evidenceReference']});
 await h.registry('/project',async state=>assert.equal(JSON.stringify(state),before));
 await assert.rejects(h.call({...base,background:false}),/cumulative work review due/);
 await h.call({...base,background:false,workReview:{hypothesis:'Repair measured parse failure',evidenceReference:'receipt-parse-1'}});
 await h.registry('/project',async state=>assert.equal(state.records[0].workAccounting.preparedSteps,240));
 const after=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);assert.equal(after.owners[0].nextDispatch.workReview.requiredWhenIdle,false);assert.equal(h.calls.length,2);
});
test('native compaction keeps ownership and resets only intent delivery acknowledgement',async t=>{
 const h=await harness(t);await h.call({...base,background:false});const child=h.sessions.find(s=>s.parentID==='root');child.lastAssistantID='last-message';let compacted;
 h.ctx.session.compact=async input=>{compacted=input;};
 const result=await h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'Parsing repair verified',expectedEvidence:'receipt-parse-1'}});
 assert.equal(result.metadata.status,'compacting');assert.equal(compacted.sessionID,child.id);assert.match(compacted.id,/^msg_/);assert.equal(h.calls.length,1);
 await h.call({...base,sessionID:child.id});assert.equal(h.calls.length,1);
 child.lastCompaction={id:compacted.id,status:'completed'};child.active=false;await assert.rejects(h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'same',expectedEvidence:'same'}}),/no new observed context/);
 await h.call({...base,sessionID:child.id,background:false});assert.match(h.calls.at(-1).prompt,/Shared user intent/);
});
test('compaction reconciliation is generation-scoped and status only records the matching native outcome',async t=>{
 const h=await harness(t);await h.call({...base,background:false});const child=h.sessions.find(s=>s.parentID==='root');let requested=[];
 child.lastAssistantID='assistant-a';h.ctx.session.compact=async input=>requested.push(input);
 await h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'A',expectedEvidence:'receipt-a'}});
 const [a]=requested;child.lastCompaction={id:'other-generation',status:'completed'};
 let status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal(status.owners[0].state,'compacting');assert.equal(status.owners[0].compactionOutcome,undefined);assert.equal(h.calls.length,1);
 child.lastCompaction={id:a.id,status:'failed'};
 status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal(status.owners[0].state,'awaiting_recovery');assert.equal(status.owners[0].compactionOutcome.status,'failed');assert.deepEqual(status.owners[0].continuationOwner,{parentID:'root',childID:child.id,action:'recover_same_child'});assert.equal(h.calls.length,1);
 child.lastAssistantID='assistant-b';await h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'B',expectedEvidence:'receipt-b'}});
 const b=requested.at(-1);assert.notEqual(a.id,b.id);child.lastCompaction={id:b.id,status:'completed'};
 status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content);
 assert.equal(status.owners[0].compactionOutcome.id,b.id);assert.equal(status.owners[0].compactionOutcome.status,'completed');assert.deepEqual(status.owners[0].compactionHistory.map(x=>[x.id,x.status]),[[a.id,'failed'],[b.id,'completed']]);assert.equal('compactionFailed' in status.owners[0],false);assert.equal(h.calls.length,1);
});
test('matching compaction outcome survives plugin restart with the same continuation owner',async t=>{
 const h=await harness(t);await h.call({...base,background:false});const child=h.sessions.find(s=>s.parentID==='root');child.lastAssistantID='assistant-a';let compacted;
 h.ctx.session.compact=async input=>{compacted=input;};await h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'A',expectedEvidence:'receipt-a'}});
 child.lastCompaction={id:compacted.id,status:'completed'};
 const recreated=new Map([['subagent',{...h.rawNative}]]);
 await installTaskDispatch({...h.ctx,tool:{transform:async fn=>fn({get:n=>recreated.get(n),update:(n,fn)=>fn(recreated.get(n)),add:tool=>recreated.set(tool.name,tool)})}},{registry:createRegistry(h.dir),globalRegistry:createRegistry(path.join(h.dir,'global-writers')),loadRoutingPolicy:()=>undefined,loadSessions:async()=>h.sessions,loadSources:async()=>['msg_user','msg_correction']});
 const status=JSON.parse((await recreated.get('task_dispatch_status').execute({taskId:'release'},{sessionID:'root'})).content);
 assert.equal(status.owners[0].state,'awaiting_continuation');assert.equal(status.owners[0].compactionOutcome.id,compacted.id);assert.deepEqual(status.owners[0].continuationOwner,{parentID:'root',childID:child.id,action:'resume_same_child'});assert.equal(h.calls.length,1);
});
test('status distinguishes an idle native worker from stale recorded running work without completing it',async t=>{
 const h=await harness(t);const result=await h.call({...base,background:true});const child=h.sessions.find(s=>s.id===result.metadata.sessionID);child.active=false;child.lastIdleOutcome='succeeded';
 const status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];
 assert.equal(status.recordedState,'running');assert.equal(status.effectiveState,'awaiting_result_collection');assert.deepEqual(status.nativeExecution,{active:false,lastIdleOutcome:'succeeded'});assert.equal(h.calls.length,1);
});
test('status collection eligibility matches collect structural checks and reports the recorded parent',async t=>{
 const h=await harness(t);const started=await h.call({...base,background:true});const child=h.sessions.find(s=>s.id===started.metadata.sessionID);child.active=false;
 let owner=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];
 assert.equal(owner.collection.eligibleForInspection,true);assert.equal(owner.collection.blockedReason,undefined);assert.equal(owner.collection.responsibleParentID,'root');
 await h.registry('/project',async(state,save)=>{state.records[0].completionBinding.generation=99;await save();});owner=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];assert.equal(owner.collection.eligibleForInspection,false);assert.equal(owner.collection.blockedReason,'completion binding does not match the recorded generation');
 await h.registry('/project',async(state,save)=>{state.records[0].completionBinding.generation=state.records[0].admissionGeneration;await save();});
 child.agent='scout';owner=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];assert.equal(owner.collection.eligibleForInspection,false);assert.equal(owner.collection.blockedReason,'child role does not match the recorded role');
 child.agent='builder';child.model='openai/other#medium';owner=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];assert.equal(owner.collection.eligibleForInspection,false);assert.equal(owner.collection.blockedReason,'child model does not match the recorded model');
 child.model=undefined;await h.registry('/project',async(state,save)=>{state.records[0].intentRevision=2;await save();});owner=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];assert.equal(owner.collection.eligibleForInspection,false);assert.equal(owner.collection.blockedReason,'recorded intent is stale');
 owner=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status',child.id)).content).owners[0];assert.equal(owner.collection.eligibleForInspection,false);assert.equal(owner.collection.blockedReason,'caller is not the recorded parent');
});
test('background collection requires an exact generation receipt and is idempotent',async t=>{
 let reads=0;const h=await harness(t,undefined,undefined,{loadCompletionReceipt:async()=>{reads++;return {promptID:'prompt',assistantID:'answer',assistantSeq:2,idleID:'idle',idleSeq:3};}});
 const started=await h.call({...base,background:true});const id=started.metadata.sessionID;h.sessions.find(s=>s.id===id).active=false;
 const collect={taskId:'release',workKey:'backend',sessionID:id,generation:1};
 const first=JSON.parse((await h.call(collect,'task_dispatch_collect')).content);assert.equal(first.status,'completed');assert.equal(reads,1);
 let status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];assert.equal(status.collection.terminalEvidenceVerified,true);
 const second=JSON.parse((await h.call(collect,'task_dispatch_collect')).content);assert.equal(second.status,'completed');assert.equal(reads,1);
 await h.registry('/project',async(state,save)=>{state.records[0].completionReceipt.generation=0;await save();});status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners[0];assert.equal(status.collection.terminalEvidenceVerified,false);
 await assert.rejects(h.call({...collect,generation:2},'task_dispatch_collect'),/parent, task, work key, child, and generation exactly/);
});

const terminalFixture = outcome => ({outcome,promptID:'prompt',assistantID:'answer',assistantSeq:2,idleID:'idle',idleSeq:3,completedAt:300});
test('terminal reconciliation excludes historical roots behind nested native parents',()=>{
 const root={id:'root'},parent={id:'parent',parentID:'root'},child={id:'child',parentID:'parent',active:false,agent:'builder',model:'openai/model#medium'};
 const record={rootID:'root',parentID:'parent',agent:'builder',state:'running',admissionGeneration:1,completionBinding:{background:true,generation:1},routing:{selected:'openai/model#medium'}};
 assert.equal(terminalSettlementEligibility(record,child,[root,parent,child],'parent'),undefined);
 root.canonicalSessionID='canonical';
 assert.match(terminalSettlementEligibility(record,child,[root,parent,child],'parent'),/historical/);
});
async function stoppedGeneration(t, outcome='failed', options={}) {
 const h=await harness(t,undefined,undefined,{loadTerminalReceipt:async()=>terminalFixture(outcome),...options});
 const started=await h.call({...base,background:true,model:'openai/model#medium'});
 const child=h.sessions.find(s=>s.id===started.metadata.sessionID);child.active=false;child.model=h.calls[0].model;
 await h.registry('/project',async(state,save)=>{setIntent(state,{rootID:'root',taskId:'release',intent:{...intent,outcome:'Wind down',sourceMessageIDs:['msg_correction']},expectedRevision:1,actorSessionID:'root'});await save();});
 return {...h,child,args:{taskId:'release',workKey:'backend',sessionID:child.id,generation:1}};
}
test('stale terminal generations settle without accepting current intent, inference, or quota reads',async t=>{
 let quota=0;const h=await stoppedGeneration(t,'failed',{loadQuota:async()=>{quota++;return {};}});
 const calls=h.calls.length,quotaBefore=quota;
 await assert.rejects(h.call(h.args,'task_dispatch_collect'),/collectable terminal boundary/);
 const status=JSON.parse((await h.call({summary:true},'task_dispatch_status')).content);
 assert.equal(status.owners[0].terminalReconciliation.eligibleForInspection,true);
 const result=JSON.parse((await h.call(h.args,'task_dispatch_reconcile_terminal')).content);
 assert.equal(result.status,'settled');assert.equal(result.receipt.outcome,'failed');assert.equal(result.acceptedForCurrentIntent,false);
 assert.equal(result.ownershipReleased,true);assert.equal(result.inferenceStarted,false);
 assert.deepEqual(JSON.parse((await h.call(h.args,'task_dispatch_reconcile_terminal')).content),result);
 await h.registry('/project',async state=>{assert.equal(state.records[0].state,'settled');assert.equal(state.records[0].completionReceipt,undefined);assert.equal(state.records[0].terminalHistory.length,1);assert.equal(state.records[0].intentRevision,1);assert.equal(state.intentEvidence,undefined);});
 await createRegistry(path.join(h.dir,'global-writers'))('all-writers',async state=>assert.deepEqual(state.leases,[]));
 await assert.rejects(h.hooks.get('model.request')({sessionID:h.child.id,agent:'builder'}),/assignment superseded/);
 assert.equal(h.calls.length,calls);assert.equal(quota,quotaBefore);
});
test('stale successes and cancellations archive exact outcomes, never current-task completion',async t=>{
 for(const outcome of ['succeeded','interrupted']) {
  const h=await stoppedGeneration(t,outcome);
  const result=JSON.parse((await h.call(h.args,'task_dispatch_reconcile_terminal')).content);
  assert.equal(result.receipt.outcome,outcome);assert.equal(result.status,'settled');assert.equal(result.acceptedForCurrentIntent,false);
  await h.registry('/project',async state=>assert.equal(state.records[0].completionReceipt,undefined));
 }
});
test('terminal reconciliation preserves exact parent, generation, model and inactivity checks',async t=>{
 let reads=0;const h=await stoppedGeneration(t,'failed',{loadTerminalReceipt:async()=>{reads++;return terminalFixture('failed');}});
 await assert.rejects(h.call(h.args,'task_dispatch_reconcile_terminal',h.child.id),/recorded parent/);
 await assert.rejects(h.call({...h.args,generation:2},'task_dispatch_reconcile_terminal'),/generation exactly/);
 h.child.active=true;await assert.rejects(h.call(h.args,'task_dispatch_reconcile_terminal'),/inactivity/);h.child.active=false;
 h.sessions.push({id:'active-grandchild',parentID:h.child.id,agent:'builder',active:true});await assert.rejects(h.call(h.args,'task_dispatch_reconcile_terminal'),/active descendant/);h.sessions.pop();
 const model=h.child.model;h.child.model='openai/other#medium';await assert.rejects(h.call(h.args,'task_dispatch_reconcile_terminal'),/role or model/);h.child.model=model;
 assert.equal(reads,0);
 await h.registry('/project',async(state,save)=>{state.records[0].denial={category:'native_permission'};await save();});
 await h.call(h.args,'task_dispatch_reconcile_terminal');
 await h.registry('/project',async state=>assert.equal(state.records[0].denial.category,'native_permission'));
});
test('unverified or racing terminal evidence cannot settle or release a lease',async t=>{
 for(const mode of ['missing','changed','active']) {
  let reads=0;let child;
  const h=await stoppedGeneration(t,'failed',{loadTerminalReceipt:async()=>{
   reads++;if(mode==='missing')return null;
   if(mode==='active'&&child)child.active=true;
   return {...terminalFixture('failed'),idleID:mode==='changed'&&reads>1?'other-idle':'idle'};
  }});child=h.child;
  await assert.rejects(h.call(h.args,'task_dispatch_reconcile_terminal'),/no exact native|boundary changed/);
  await h.registry('/project',async state=>{assert.equal(state.records[0].state,'running');assert.equal(state.records[0].terminalSettlement,undefined);});
  await createRegistry(path.join(h.dir,'global-writers'))('all-writers',async state=>assert.equal(state.leases.length,1));
 }
});
test('successful current-intent results still require normal collection',async t=>{
 const h=await harness(t,undefined,undefined,{loadTerminalReceipt:async()=>terminalFixture('succeeded')});
 const started=await h.call({...base,background:true,model:'openai/model#medium'}),child=h.sessions.find(s=>s.id===started.metadata.sessionID);child.active=false;child.model=h.calls[0].model;
 await assert.rejects(h.call({taskId:'release',workKey:'backend',sessionID:child.id,generation:1},'task_dispatch_reconcile_terminal'),/use task_dispatch_collect/);
});
test('root progress advice uses native visible text and never changes execution or registry state',async t=>{
 const at=2*ROOT_PROGRESS_MS;const h=await harness(t,undefined,undefined,{now:()=>at});
 Object.assign(h.sessions[0],{executionStartedAt:1,lastVisibleTextAt:1});
 let before;await h.registry('/project',async state=>{before=JSON.stringify(state);});
 const persisted=[];h.ctx.session.synthetic=async input=>persisted.push(input);
 const event={sessionID:'root',agent:'router',system:[],messages:[],tools:{}};
 await h.hooks.get('context')(event);assert.deepEqual(event.system,[]);
 assert.deepEqual(event.messages,[]); // persisted only: admitted at the next step boundary, no transient tail
 assert.deepEqual(persisted.map(p=>[p.sessionID,p.text,p.resume]),[['root',rootProgressReminder,false]]);
 await h.hooks.get('context')(event);assert.equal(event.messages.length,0);assert.equal(persisted.length,1);
 h.sessions[0].lastVisibleTextAt=at-100;
 const recent={sessionID:'root',agent:'router',system:[],messages:[],tools:{}};await h.hooks.get('context')(recent);assert.deepEqual([recent.system,recent.messages],[[],[]]);
 const native={sessionID:'root',agent:'build',system:[],messages:[],tools:{}};await h.hooks.get('context')(native);assert.deepEqual([native.system,native.messages],[[],[]]);
 await h.registry('/project',async state=>assert.equal(JSON.stringify(state),before));assert.equal(h.calls.length,0);
});
test('background collection rejects foreign parent, active descendants, and legacy bindings',async t=>{
 const receipt=async()=>({promptID:'prompt',assistantID:'answer',assistantSeq:2,idleID:'idle',idleSeq:3});
 const h=await harness(t,undefined,undefined,{loadCompletionReceipt:receipt});const started=await h.call({...base,background:true}),id=started.metadata.sessionID;h.sessions.find(s=>s.id===id).active=false;
 const collect={taskId:'release',workKey:'backend',sessionID:id,generation:1};
 await assert.rejects(h.call(collect,'task_dispatch_collect',id),/parent, task, work key, child, and generation exactly/);
 h.sessions.push({id:'descendant',parentID:id,agent:'builder',directory:'/project',active:true});await assert.rejects(h.call(collect,'task_dispatch_collect'),/collectable terminal boundary/);h.sessions.pop();
 await h.registry('/project',async(state,save)=>{delete state.records[0].completionBinding;await save();});await assert.rejects(h.call(collect,'task_dispatch_collect'),/has no completion binding/);
});
test('collected background receipts survive plugin recreation and stale native evidence blocks review',async t=>{
 let receipt={promptID:'prompt',assistantID:'answer',assistantSeq:2,idleID:'idle',idleSeq:3};
 const loadCompletionReceipt=async()=>receipt;
 const h=await harness(t,undefined,undefined,{loadCompletionReceipt});
 const author=await h.call({...base,background:true}),sessionID=author.metadata.sessionID;
 h.sessions.find(s=>s.id===sessionID).active=false;
 const args={taskId:'release',workKey:'backend',sessionID,generation:1};
 const before=JSON.parse((await h.call(args,'task_dispatch_collect')).content);
 h.tools.set('subagent',{...h.rawNative});
 await installTaskDispatch(h.ctx,{registry:createRegistry(h.dir),globalRegistry:createRegistry(path.join(h.dir,'global-writers')),loadSessions:async()=>h.sessions,loadSources:async()=>['msg_user'],loadRoutingPolicy:()=>undefined,loadCompletionReceipt});
 assert.deepEqual(JSON.parse((await h.call(args,'task_dispatch_collect')).content),before);
 receipt=null;
 await assert.rejects(h.call({...base,workKey:'review',operation:'inspect',agent:'builder',requiredCapabilities:['shell'],writePaths:[],routing:{complexity:'standard',risk:'normal',reviewOfChildID:sessionID,reviewIndependence:'preferred'}}),/receipt|evidence|generation/);
 assert.equal(h.calls.length,1,'collection and rejected review must not start inference');
});

test('native model steps cannot escape an unfinished managed root',async t=>{
 const h=await harness(t);await h.call({...base,background:true});
 await assert.rejects(h.hooks.get('model.request')({sessionID:'root',agent:'build'}),/managed task ownership/);
 h.sessions.push({id:'fresh-native',agent:'build',active:true});
 await h.hooks.get('model.request')({sessionID:'fresh-native',agent:'build'});
});

test('native Effect codec inputs use the pinned JSON contract without cloning functions',async t=>{
 const h=await harness(t,undefined,function EffectCodec(){});
 const event={agent:'build',sessionID:'root',tools:{subagent:{...h.tools.get('subagent')}},system:[]};
 await h.hooks.get('context')(event);
 assert.equal(event.tools.subagent.input.type,'object');assert.deepEqual(event.tools.subagent.input.required,['agent','description','prompt']);
 assert.ok(event.tools.subagent.input.properties.model.description.includes('explicitly'));
 const result=await h.tools.get('subagent').execute({agent:'explore',description:'Inspect files',prompt:'Inspect files'},{sessionID:'root',agent:'build',progress:async()=>{}});
 assert.equal(result.content,'OK');assert.equal(h.calls.length,1);
});

test('verify requires shell, preserves explicit model and reserves writes despite edit denial',async t=>{
 const h=await harness(t);const list=h.ctx.agent.list;
 h.ctx.agent.list=async()=>({data:[...(await list()).data,{id:'harness-verifier',model:'openai/fixture-strong#high',permissions:[{action:'edit',resource:'*',effect:'deny'},{action:'subagent',resource:'*',effect:'deny'}]}]});
 await assert.rejects(h.call({...base,agent:'scout',operation:'verify',requiredCapabilities:[],prompt:'Run the checks',writePaths:[]}),/cannot perform shell/);
 assert.equal(h.calls.length,0);
 await assert.rejects(h.call({...base,agent:'harness-verifier',operation:'inspect',requiredCapabilities:[],writePaths:[]}),/verifier requires operation verify/);
 const result=await h.call({...base,agent:'harness-verifier',operation:'verify',requiredCapabilities:[],prompt:'Run the checks',writePaths:[],model:'anthropic/fixture-opus#high'});
 assert.equal(reportOf(result),'OK');assert.equal(h.calls[0].model,'anthropic/fixture-opus#high');
 await h.registry('/project',async state=>assert.deepEqual(state.records[0].writePaths,['.']));
});
test('scoped edit eligibility supports verifier artifact continuations without granting workspace access',async t=>{
 const scopedPermissions=[{action:'shell',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'deny'},{action:'edit',resource:'artifacts/*',effect:'allow'},{action:'subagent',resource:'*',effect:'deny'}];
 assert.equal(hasCapability({permissions:scopedPermissions},'edit'),true);
 assert.equal(scopedPermissions.some(rule=>rule.action==='edit'&&rule.resource==='*'&&rule.effect==='allow'),false);
 const h=await harness(t);const list=h.ctx.agent.list;
 h.ctx.agent.list=async()=>({data:[...(await list()).data,{id:'harness-verifier',model:'openai/fixture-strong#high',permissions:scopedPermissions},{id:'harness-scoped-inspector',permissions:scopedPermissions},{id:'harness-readonly',permissions:[{action:'shell',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'deny'}]}]});
 const verifier={...base,agent:'harness-verifier',operation:'verify',requiredCapabilities:['shell','edit'],prompt:'Verify artifact',writePaths:['artifacts/report.json'],background:true};
 const first=await h.call(verifier);const sessionID=first.metadata.sessionID;
 await h.registry('/project',async state=>assert.deepEqual(state.records[0].writePaths,['artifacts/report.json']));
 await h.call({action:'set',taskId:'release',expectedRevision:1,intent:{...intent,target:'Rebound artifact',sourceMessageIDs:['msg_correction']}},'task_intent');
 h.sessions.find(session=>session.id===sessionID).active=false;
 await h.call({...verifier,intentRevision:2,sessionID,writePaths:undefined});
 await h.registry('/project',async state=>assert.deepEqual(state.records[0].writePaths,['artifacts/report.json']));
 await h.call({...verifier,intentRevision:2,workKey:'artifact-next',writePaths:['artifacts/next.json']});
 await h.call({...base,intentRevision:2,workKey:'scoped-inspect',operation:'inspect',agent:'harness-scoped-inspector',requiredCapabilities:[],description:'Inspect artifact',prompt:'Inspect artifact',writePaths:undefined});
 await h.registry('/project',async state=>assert.deepEqual(state.records.find(record=>record.workKey==='scoped-inspect').writePaths,[]));
 const currentList=h.ctx.agent.list;
 h.ctx.agent.list=async()=>({data:(await currentList()).data.map(agent=>agent.id==='harness-verifier'?{...agent,permissions:[{action:'shell',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'deny'}]}:agent)});
 await assert.rejects(h.call({...verifier,intentRevision:2,sessionID,writePaths:undefined}),error=>{
  assert.match(error.message,/existing same-identity assignment/);assert.match(error.message,/missing required capability: edit/);return true;
 });
 await assert.rejects(h.call({...base,workKey:'readonly-artifact',agent:'harness-readonly',operation:'verify',requiredCapabilities:['shell','edit'],prompt:'Verify without edit access',writePaths:['artifacts/readonly.json']}),error=>{
  assert.equal(error.code,'TASK_DISPATCH_CAPABILITY_MISMATCH');assert.match(error.message,/cannot perform edit/);return true;
 });
 assert.equal(h.calls.some(call=>call.agent==='harness-readonly'),false);
});
test('enabled routing policy requires assessment for new work but preserves admitted continuation',async t=>{
 const policy={version:1,enabled:true,roles:{}};
 const h=await harness(t,undefined,undefined,{loadRoutingPolicy:()=>policy,loadQuota:async()=>({})});
 await assert.rejects(h.call(base),/ROUTING_ASSESSMENT_REQUIRED/);
 assert.equal(h.calls.length,0);await h.registry('/project',async state=>assert.equal(state.records.length,0));
 const first=await h.call({...base,routing:{complexity:'standard',risk:'normal'}});
 const next=await h.call({...base,sessionID:first.metadata.sessionID});
 assert.equal(next.metadata.sessionID,first.metadata.sessionID);assert.equal(h.calls.length,2);
});

test('root status delivers nested current-generation recovery to its real parent only',async t=>{
 const h=await harness(t);const {quotaRecoveryReceipt,enqueueQuotaRecovery}=await import('../plugins/v2/quota-recovery.mjs');
 h.sessions.push({id:'coord',parentID:'root',agent:'coordinator',active:false},{id:'nested',parentID:'coord',agent:'builder',active:false});
 const error=Object.assign(new Error('fixture'),{code:'SUBSCRIPTION_QUOTA_CHECK_FAILED',quota:{category:'telemetry_failure'},detail:{reason:'timeout'}});
 await h.registry('/project',async(state,save)=>{
  state.records.push({key:'nested',rootID:'root',parentID:'coord',childID:'nested',taskId:'release',workKey:'nested',state:'failed',admissionGeneration:2});
  for(const generation of [1,2])enqueueQuotaRecovery(state,quotaRecoveryReceipt({error,parentID:'coord',childID:'nested',generation}));await save();
 });
 const notices=[];h.ctx.session.synthetic=async notice=>notices.push(notice);
 const status=JSON.parse((await h.call({},'task_dispatch_status')).content);
 assert.equal(notices.length,1);assert.equal(notices[0].sessionID,'coord');assert.equal(notices[0].resume,false);assert.equal(notices[0].metadata.generation,2);
 assert.equal(status.quotaRecoveryPending.length,0);assert.equal(h.calls.length,0);
 await h.call({},'task_dispatch_status');assert.equal(notices.length,1);
 await h.registry('/project',async state=>{assert.equal(state.quotaRecoveryOutbox[0].deliveredAt,undefined);assert.ok(state.quotaRecoveryOutbox[1].deliveredAt);});
});

test('routing assessment cannot mask an existing denial without a child',async t=>{
 const policy={version:1,enabled:true,roles:{}};
 const h=await harness(t,async()=>{throw new Error('Subagent denied: builder');},undefined,{loadRoutingPolicy:()=>policy,loadQuota:async()=>({})});
 await assert.rejects(h.call({...base,routing:{complexity:'standard',risk:'normal'}}),/Subagent denied/);
 await assert.rejects(h.call(base),/admission remains denied/);
 assert.equal(h.calls.length,1);
});

test('review provenance binds a completed implementation owner and rejects forged, stale, or active references',async t=>{
 const policy={version:1,enabled:true,roles:{reviewer:[{ref:'anthropic/reviewer#high'}]}};
 const healthy={checked_at:new Date().toISOString(),availability:'available',credit_risk:'none',financial:{extra_usage_enabled:false},windows:[{scope:'account',used_percent:20,remaining_percent:80,duration_minutes:10080,pace_delta:0,resets_at:new Date(Date.now()+60_000).toISOString()}]};
 const h=await harness(t,undefined,undefined,{loadRoutingPolicy:()=>policy,loadQuota:async()=>({catalog:[{providerID:'anthropic',id:'reviewer',variants:[{id:'high'}]}],pools:{anthropic:healthy}})});
 const list=h.ctx.agent.list;h.ctx.agent.list=async()=>({data:[...(await list()).data,{id:'reviewer',model:'anthropic/reviewer#high',permissions:[{action:'shell',resource:'*',effect:'allow'},{action:'edit',resource:'*',effect:'deny'},{action:'subagent',resource:'*',effect:'deny'}]}]});
 const author=await h.call({...base,model:'openai/author#medium',routing:{complexity:'standard',risk:'normal'}});
 const review={...base,taskId:'release',workKey:'review',operation:'inspect',agent:'reviewer',description:'Review implementation',prompt:'Review completed implementation',requiredCapabilities:['shell'],writePaths:[],routing:{complexity:'complex',risk:'high',reviewOfChildID:author.metadata.sessionID,reviewIndependence:'required'}};
 const accepted=await h.call(review);assert.equal(h.calls.at(-1).model,'anthropic/reviewer#high');
 await h.registry('/project',async state=>assert.deepEqual(state.records.find(record=>record.workKey==='review').routing.reviewProvenance,{childID:author.metadata.sessionID,model:'openai/author#medium',source:'admitted_route',generation:1}));
 const continued=await h.call({...review,sessionID:accepted.metadata.sessionID,routing:{complexity:'complex',risk:'high',reviewOfChildID:author.metadata.sessionID}});assert.equal(continued.metadata.sessionID,accepted.metadata.sessionID);assert.equal(h.calls.at(-1).model,'anthropic/reviewer#high');
 const authorIndex=h.sessions.findIndex(s=>s.id===author.metadata.sessionID),authorSession=h.sessions.splice(authorIndex,1)[0];
 await assert.rejects(h.call({...review,sessionID:accepted.metadata.sessionID}),/unknown, stale, or outside/);
 h.sessions.splice(authorIndex,0,authorSession);
 await h.registry('/project',async(state,save)=>{state.records.find(r=>r.childID===author.metadata.sessionID).admissionGeneration=2;await save();});
 await assert.rejects(h.call({...review,sessionID:accepted.metadata.sessionID}),/author generation changed/);
 await h.registry('/project',async(state,save)=>{state.records.find(r=>r.childID===author.metadata.sessionID).admissionGeneration=1;await save();});
 await assert.rejects(h.call({...review,sessionID:accepted.metadata.sessionID,routing:{complexity:'complex',risk:'high',reviewOfChildID:author.metadata.sessionID,reviewIndependence:'preferred'}}),/retain its admitted independence requirement/);
 await assert.rejects(h.call({...review,sessionID:accepted.metadata.sessionID,model:'openai/reviewer#high'}),/retain its admitted reviewer model/);
 await assert.rejects(h.call({...review,workKey:'injected',routing:{...review.routing,reviewProvenance:{childID:'forged',model:'anthropic/forged#high'}}}),/invalid routing assessment/);
 await assert.rejects(h.call({...review,workKey:'forged',routing:{...review.routing,reviewOf:'anthropic/forged#high'}}),/does not match/);
 await assert.rejects(h.call({...review,workKey:'stale',routing:{...review.routing,reviewOfChildID:'missing'}}),/unknown, stale, or outside/);
 h.sessions.find(session=>session.id===author.metadata.sessionID).active=true;
 await assert.rejects(h.call({...review,workKey:'active'}),/review author is still active/);
 h.sessions.find(session=>session.id===author.metadata.sessionID).active=false;
 await h.registry('/project',async(state,save)=>{state.records.find(record=>record.workKey==='backend').state='running';await save();});
 await assert.rejects(h.call({...review,workKey:'idle-without-completion'}),/no completed admitted implementation generation \(recorded state: running\)/);
 await assert.rejects(h.call({...review,workKey:'required-without-owner',routing:{complexity:'complex',risk:'high',reviewIndependence:'required'}}),/needs routing\.reviewOfChildID/);
 assert.equal(h.calls.length,3);
});


test('summary exposes observed context and safe checkpoint action without starting work',async t=>{
 const h=await harness(t);const first=await h.call({...base,background:true});const id=first.metadata.sessionID;
 const child=h.sessions.find(s=>s.id===id);Object.assign(child,{contextTokens:450000,contextObservedAt:1234,contextMessageID:'msg_usage',lastAssistantID:'msg_last'});
 let compactCalls=0;h.ctx.session.compact=async()=>{compactCalls++;};
 const calls=h.calls.length;
 let status=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 assert.equal(status.owners[0].workCheckpoint.highContext.used,450000);assert.equal(status.owners[0].context.blockedReason,'wait_for_current_work');assert.equal(status.selfContext.status,'unknown');
 child.active=false;
 status=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 assert.equal(status.owners[0].context.action,'collect_then_compact_same_child');assert.equal(status.owners[0].context.eligibleForCompaction,false);
 await h.registry('/project',async(state,save)=>{Object.assign(state.records[0],{state:'completed',completionReceipt:{generation:1}});await save();});
 status=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 assert.equal(status.owners[0].context.eligibleForCompaction,true,JSON.stringify(status.owners[0].context));assert.equal(status.owners[0].context.action,'compact_same_child');assert.equal(status.owners[0].context.childID,id);
 assert.equal(h.calls.length,calls);assert.equal(compactCalls,0);
 const summary=summarizeTaskDispatchStatus({selfContext:{status:'known',tokens:5,prompt:'SECRET'},owners:[{context:{status:'unknown',prompt:'SECRET'}}]});
 assert.equal(JSON.stringify(summary).includes('SECRET'),false);
});


test('compaction preserves an uncollected background generation until its exact receipt is collected',async t=>{
 let available=true;const receipt={promptID:'prompt',assistantID:'answer',assistantSeq:2,idleID:'idle',idleSeq:3};
 const h=await harness(t,undefined,undefined,{loadCompletionReceipt:async()=>available?receipt:null});
 const started=await h.call({...base,background:true});const id=started.metadata.sessionID;
 const child=h.sessions.find(s=>s.id===id);Object.assign(child,{active:false,lastAssistantID:'answer',contextTokens:450000});
 let compactCalls=0;h.ctx.session.compact=async()=>{compactCalls++;};
 const input={...base,sessionID:id,compact:true,checkpoint:{objective:'Retain validated repair',expectedEvidence:'receipt-current'}};
 await assert.rejects(h.call(input),/collect the current background generation before compaction/);
 assert.equal(compactCalls,0);assert.equal(h.calls.length,1);
 await h.registry('/project',async state=>{assert.equal(state.records[0].state,'running');assert.equal(state.records[0].admissionGeneration,1);assert.equal(state.records[0].compactedThrough,undefined);});
 await h.call({taskId:'release',workKey:'backend',sessionID:id,generation:1},'task_dispatch_collect');
 available=false;await assert.rejects(h.call(input),/compaction completion receipt no longer matches/);assert.equal(compactCalls,0);
 available=true;await h.call(input);assert.equal(compactCalls,1);assert.equal(h.calls.length,1);
});


test('failed background compaction recovery retains the previously verified source receipt only',async t=>{
 let available=true;const receipt={promptID:'prompt',assistantID:'answer',assistantSeq:2,idleID:'idle',idleSeq:3};
 const h=await harness(t,undefined,undefined,{loadCompletionReceipt:async()=>available?receipt:null});
 const started=await h.call({...base,background:true});const id=started.metadata.sessionID;const child=h.sessions.find(s=>s.id===id);Object.assign(child,{active:false,lastAssistantID:'answer',contextTokens:450000});
 await h.call({taskId:'release',workKey:'backend',sessionID:id,generation:1},'task_dispatch_collect');
 const compactions=[];h.ctx.session.compact=async input=>compactions.push(input);
 const input={...base,sessionID:id,compact:true,checkpoint:{objective:'Retain validated repair',expectedEvidence:'receipt-current'}};
 await h.call(input);available=false;child.lastCompaction={id:compactions[0].id,status:'failed'};child.lastAssistantID='failed-compaction-assistant';
 let status=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 assert.equal(status.owners[0].context.action,'inspect_failed_compaction');assert.equal(status.owners[0].context.eligibleForCompaction,false);
 await h.call({...input,checkpoint:{objective:'Changed recovery approach',expectedEvidence:'failure-receipt'}});assert.equal(compactions.length,2);assert.equal(h.calls.length,1);
 child.lastCompaction={id:compactions[1].id,status:'failed'};child.lastAssistantID='next-failed-compaction';await h.call({taskId:'release'},'task_dispatch_status');
 await h.registry('/project',async(state,save)=>{state.records[0].compactionSourceEvidence.childID='other';await save();});
 await assert.rejects(h.call(input),/compaction recovery source evidence is unavailable or mismatched/);assert.equal(compactions.length,2);
});

test('compaction cannot treat a stale assignment as delivery of current intent',async t=>{
 const h=await harness(t);const first=await h.call({...base,background:false});const child=h.sessions.find(s=>s.id===first.metadata.sessionID);child.lastAssistantID='answer';let compactions=0;h.ctx.session.compact=async()=>{compactions++;};
 await h.call({action:'set',taskId:'release',expectedRevision:1,intent:{...intent,target:'Corrected target',sourceMessageIDs:['msg_correction']}},'task_intent');
 await assert.rejects(h.call({...base,sessionID:child.id,intentRevision:2,compact:true,checkpoint:{objective:'Retain result',expectedEvidence:'receipt'}}),/deliver the current intent.*before compaction/);
 assert.equal(compactions,0);assert.equal(h.calls.length,1);
});

test('generation timing persists collection and continuation without status-side execution',async t=>{
 let clock=100;
 const h=await harness(t,undefined,undefined,{now:()=>clock,loadCompletionReceipt:async()=>({promptID:'prompt',assistantID:'answer',assistantSeq:2,idleID:'idle',idleSeq:3,completedAt:200})});
 const start=await h.call({...base,background:true});const id=start.metadata.sessionID;
 h.sessions.find(s=>s.id===id).active=false;clock=250;
 const collect={taskId:'release',workKey:'backend',sessionID:id,generation:1};
 await h.call(collect,'task_dispatch_collect');
 clock=350;await h.call(collect,'task_dispatch_collect');
 let owner=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content).owners[0];
 assert.equal(owner.timing.generations[0].completedAt,200);assert.equal(owner.timing.generations[0].collectedAt,250);assert.equal(owner.timing.generations[0].completionToCollectionMs,50);
 let before;await h.registry('/project',async state=>{before=JSON.stringify(state);});
 await h.call({taskId:'release',summary:true},'task_dispatch_status');
 await h.registry('/project',async state=>assert.equal(JSON.stringify(state),before));assert.equal(h.calls.length,1);
 clock=400;await h.call({...base,sessionID:id,background:true});
 owner=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content).owners[0];
 assert.equal(owner.timing.generations[0].continuationGeneration,2);assert.equal(owner.timing.generations[0].collectionToContinuationMs,150);
});


test('review preflight covers task-wide and lane-only requirements without inventing acknowledgement',()=>{
 const r={workCheckpoint:{startedAt:1,preparedSteps:0},workAccounting:{preparedSteps:0,continuations:0,reviewBaseline:{preparedSteps:0,continuations:0}}};
 assert.deepEqual(dispatchReviewRequirement(r,{due:true},2),{requiredWhenIdle:true,laneDue:false,taskDue:true,requiredFields:['hypothesis','evidenceReference']});
 r.workAccounting.preparedSteps=120;
 assert.deepEqual(dispatchReviewRequirement(r,{due:false},2),{requiredWhenIdle:true,laneDue:true,taskDue:false,requiredFields:['hypothesis','evidenceReference']});
 const raw=JSON.stringify(r);dispatchReviewRequirement(r,{due:false},2);assert.equal(JSON.stringify(r),raw);
 const summary=summarizeTaskDispatchStatus({owners:[{nextDispatch:{workReview:{requiredWhenIdle:true,laneDue:true,taskDue:false,prompt:'SECRET'}}}]});assert.equal(JSON.stringify(summary).includes('SECRET'),false);
});


test('integration template uses existing fields without reads, state changes, quota or execution',async t=>{
 let quotaReads=0;const h=await harness(t,undefined,undefined,{loadQuota:async()=>{quotaReads++;return {};}});
 let before;await h.registry('/project',async state=>{before=JSON.stringify(state);});
 const template=JSON.parse((await h.call({kind:'integration'},'task_dispatch_template')).content);
 assert.equal(template.kind,'integration');assert.match(template.promptTemplate,/producer -> consumer/);assert.match(template.promptTemplate,/executable integration command/);assert.match(template.promptTemplate,/next existing owner/);assert.match(template.promptTemplate,/rather than freezing and handing off each small edit/);
 assert.match(template.fields['task_dispatch.writePaths'],/serializer, schema and test/);assert.match(template.fields['task_dispatch.checkIds'],/current assigned acceptance-check IDs/);
 assert.match(template.authority,/No new gate/);assert.equal(h.calls.length,0);assert.equal(quotaReads,0);
 await h.registry('/project',async state=>assert.equal(JSON.stringify(state),before));
 await assert.rejects(h.call({kind:'unknown'},'task_dispatch_template'),/unsupported assignment template/);assert.equal(h.calls.length,0);
});

test('compaction holds the parent call until exact native idle and returns continuation ownership without inference',async t=>{
 const h=await harness(t);await h.call({...base,background:false});const child=h.sessions.find(s=>s.parentID==='root');child.lastAssistantID='last-message';let requested,release,entered;
 const started=new Promise(resolve=>entered=resolve);h.ctx.session.compact=async input=>{requested=input;child.active=true;};
 h.ctx.session.wait=async input=>{assert.equal(input.sessionID,child.id);entered();await new Promise(resolve=>release=resolve);child.active=false;child.lastCompaction={id:requested.id,status:'completed'};};
 let settled=false;const pending=h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'Continue integration after summary',expectedEvidence:'retained-check'}}).then(result=>{settled=true;return result;});
 await started;assert.equal(settled,false);assert.equal(h.calls.length,1);release();const result=await pending;
 assert.equal(result.metadata.status,'awaiting_continuation');assert.equal(result.metadata.compactionID,requested.id);assert.match(result.content,/not task completion/);assert.equal(h.calls.length,1);
 await h.registry('/project',async state=>{const r=state.records[0];assert.equal(r.state,'awaiting_continuation');assert.deepEqual(r.writePaths,['backend']);assert.equal(r.compactionOutcome.id,requested.id);assert.equal(r.completionReceipt,undefined);});
});
test('native idle after a different compaction cannot settle current parent wait',async t=>{
 const h=await harness(t);await h.call({...base,background:false});const child=h.sessions.find(s=>s.parentID==='root');child.lastAssistantID='last-message';h.ctx.session.compact=async()=>{};
 h.ctx.session.wait=async()=>{child.active=false;child.lastCompaction={id:'unrelated',status:'completed'};};
 const result=await h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'Continue integration',expectedEvidence:'retained-check'}});
 assert.equal(result.metadata.status,'compacting');assert.equal(h.calls.length,1);
});
test('failed compaction returns recovery without native retries or child replacement',async t=>{
 const h=await harness(t);await h.call({...base,background:false});const child=h.sessions.find(s=>s.parentID==='root');child.lastAssistantID='last-message';let request;
 h.ctx.session.compact=async input=>{request=input;};h.ctx.session.wait=async()=>{child.active=false;child.lastCompaction={id:request.id,status:'failed'};};
 const result=await h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'Continue integration',expectedEvidence:'retained-check'}});
 assert.equal(result.metadata.status,'awaiting_recovery');assert.equal(h.calls.length,1);assert.match(result.content,/No retry/);
});

test('a later admitted generation cannot be settled by an older compaction wait',async t=>{
 const h=await harness(t);await h.call({...base,background:false});const child=h.sessions.find(s=>s.parentID==='root');child.lastAssistantID='last-message';let request;
 h.ctx.session.compact=async input=>{request=input;};h.ctx.session.wait=async()=>{child.active=false;child.lastCompaction={id:request.id,status:'completed'};await h.registry('/project',async(state,save)=>{state.records[0].admissionGeneration++;state.records[0].state='starting';await save();});};
 const result=await h.call({...base,sessionID:child.id,compact:true,checkpoint:{objective:'Continue integration',expectedEvidence:'retained-check'}});
 assert.equal(result.metadata.status,'compacting');await h.registry('/project',async state=>{assert.equal(state.records[0].state,'starting');assert.equal(state.records[0].compactionOutcome,undefined);});assert.equal(h.calls.length,1);
});

test('model-aware status and dispatch handoff share the exact catalog budget and absolute threshold without triggering compaction',async t=>{
 const h=await harness(t);await h.call({...base,background:false});const child=h.sessions.find(s=>s.parentID==='root');
 const model={providerID:'anthropic',id:'fixture-roomy',variant:'medium'};Object.assign(child,{model,contextModel:model,contextTokens:100000,lastAssistantID:'last-model-input'});
 h.ctx.model={list:async()=>({data:[{providerID:model.providerID,id:model.id,limit:{context:1000000,output:128000},variants:[{id:'medium'}]}]})};
 let before;await h.registry('/project',async state=>before=JSON.stringify(state));
 const status=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 assert.equal(status.owners[0].context.pressure,'normal');assert.equal(status.owners[0].context.limit,872000);assert.equal(status.owners[0].context.capacityBasis,'catalog_input_budget');assert.equal(status.owners[0].context.recommended,undefined);assert.equal(h.calls.length,1);
 await h.registry('/project',async state=>assert.equal(JSON.stringify(state),before));
 const next=await h.call({...base,sessionID:child.id,background:false});assert.equal(next.metadata.contextAdvice,undefined);assert.doesNotMatch(h.calls.at(-1).prompt,/High context:/);
 child.contextTokens=150000;
 const high=JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);assert.equal(high.owners[0].context.pressure,'high');assert.equal(high.owners[0].context.eligibleForCompaction,false);assert.equal(high.owners[0].context.blockedReason,'native_compaction_unavailable');assert.equal(h.calls.length,2);
});


test('validated dependency reports persist advisory context and expire on continuation without work',async t=>{
 const h=await harness(t);await h.call(base);
 const args={taskId:'release',intentRevision:1,scope:'checkpoint',status:'in_progress',progressState:'waiting_dependency',dependencySessionIDs:['ses_dependency']};
 await h.runtime.outcome(args,{sessionID:'ses_1'},async()=> 'recorded');
 const calls=h.calls.length;
 const read=async()=>JSON.parse((await h.call({taskId:'release',summary:true},'task_dispatch_status')).content);
 const first=await read();assert.equal(first.owners[0].handoff.phase,'awaiting_parent_decision');assert.equal(first.owners[0].handoff.reportedProgress.progressState,'waiting_dependency');assert.equal(first.owners[0].handoff.dependencies[0].observation,'unobserved');assert.equal(h.calls.length,calls);
 await assert.rejects(h.runtime.outcome({...args,progressState:'working'},{sessionID:'ses_1'},async()=>{throw new Error('invalid fixture outcome');}),/invalid fixture/);
 assert.equal((await read()).owners[0].handoff.reportedProgress.progressState,'waiting_dependency');
 await h.call({...base,sessionID:'ses_1'});
 assert.equal((await read()).owners[0].handoff.reportedProgress,undefined);
});

test('review after successful compaction binds the retained implementation generation only',async t=>{
 let available=true;
 const receipt={promptID:'prompt',assistantID:'answer',assistantSeq:2,idleID:'idle',idleSeq:3};
 const h=await harness(t,undefined,undefined,{loadCompletionReceipt:async()=>available?receipt:null});
 const started=await h.call({...base,background:true,model:'openai/author#medium'});
 const id=started.metadata.sessionID,child=h.sessions.find(s=>s.id===id);
 Object.assign(child,{active:false,lastAssistantID:'answer'});
 await h.call({taskId:'release',workKey:'backend',sessionID:id,generation:1},'task_dispatch_collect');
 h.ctx.session.compact=async input=>{child.lastCompaction={id:input.id,status:'completed'};};
 await h.call({...base,sessionID:id,compact:true,checkpoint:{objective:'Retain implementation',expectedEvidence:'exact-receipt'}});
 await h.call({taskId:'release'},'task_dispatch_status');
 const review={...base,workKey:'review',operation:'inspect',writePaths:[],routing:{complexity:'standard',risk:'normal',reviewOfChildID:id}};
 const accepted=await h.call(review);
 await h.registry('/project',async state=>{
  const author=state.records.find(r=>r.childID===id),reviewer=state.records.find(r=>r.childID===accepted.metadata.sessionID);
  assert.equal(author.state,'awaiting_continuation');assert.equal(author.admissionGeneration,2);
  assert.equal(reviewer.routing.reviewProvenance.generation,1);
 });
 available=false;await assert.rejects(h.call({...review,workKey:'missing-receipt'}),/no longer matches the native terminal chain/);available=true;
 child.active=true;await assert.rejects(h.call({...review,workKey:'active-author'}),/still active|overlapping writes/);child.active=false;
 const native={...child.lastCompaction};child.lastCompaction.id='different';
 await assert.rejects(h.call({...review,workKey:'other-compaction'}),/no completed admitted implementation generation/);child.lastCompaction=native;
 await h.registry('/project',async(state,save)=>{const r=state.records.find(r=>r.childID===id);r.compactionSourceEvidence.childID='forged';await save();});
 await assert.rejects(h.call({...review,workKey:'forged-source'}),/no completed admitted implementation generation/);
 await h.registry('/project',async(state,save)=>{const r=state.records.find(r=>r.childID===id);r.compactionSourceEvidence.childID=id;r.compactionOutcome.status='failed';r.state='awaiting_recovery';await save();});
 child.lastCompaction.status='failed';
 await assert.rejects(h.call({...review,workKey:'failed-compaction'}),/no completed admitted implementation generation/);
 assert.equal(h.calls.length,2);
});

// OpenCode records tool metadata through Schema.Json; nested undefined, NaN or
// non-plain values make that durable publish fail and strand the tool call.
const assertStrictJson = (value, at='metadata') => {
 if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
 if (typeof value === 'number') { assert.ok(Number.isFinite(value), `${at} is not finite`); return; }
 if (Array.isArray(value)) { value.forEach((item,i)=>assertStrictJson(item,`${at}[${i}]`)); return; }
 assert.equal(Object.getPrototypeOf(value), Object.prototype, `${at} is not a plain object`);
 for (const [key,item] of Object.entries(value)) { assert.notEqual(item, undefined, `${at}.${key} is undefined`); assertStrictJson(item,`${at}.${key}`); }
};
const foregroundNative = report => (input,context,sessions,calls) => {
 const id=input.sessionID??`ses_${calls.length}`;
 if(!sessions.some(s=>s.id===id)) sessions.push({id,parentID:context.sessionID,agent:input.agent,directory:'/project',active:false});
 return {output:{sessionID:id,status:'completed',output:report},content:`<subagent sessionID="${id}" state="completed">\n${report}\n</subagent>`,metadata:{sessionID:id,status:'completed'}};
};
test('tool metadata is reduced to strict JSON and harness-only subagent results still settle',()=>{
 assert.deepEqual(jsonMetadata({routing:{selected:'a/b#c',modelOverride:undefined,pace:NaN},list:[undefined]}),{routing:{selected:'a/b#c',pace:null},list:[null]});
 assert.equal(jsonMetadata(undefined),undefined);const cyclic={};cyclic.self=cyclic;assert.equal(jsonMetadata(cyclic),undefined);
 const compacted=settleSubagentResult({content:'Exact native compaction completed',metadata:{sessionID:'ses_1',status:'awaiting_continuation',compactionID:'msg_c',wait:undefined}});
 assert.deepEqual(compacted.output,{sessionID:'ses_1',status:'running',output:'Exact native compaction completed'});assertStrictJson(compacted.metadata);
 const retained=settleSubagentResult({content:'Existing child',metadata:{sessionID:'ses_2',status:'running'},output:{sessionID:'ses_2',status:'running',output:'Existing worker retained'}});
 assert.deepEqual(retained.output,{sessionID:'ses_2',status:'running',output:'Existing worker retained'});
});
test('foreground handoff returns the bounded final report and identity with strict JSON metadata',async t=>{
 const report='R'.repeat(HANDOFF_RESULT_LIMIT)+'MIDDLE-NOT-SHOWN'+'T'.repeat(6000)+'\nVERDICT: needs_fixes';
 const h=await harness(t,foregroundNative(report),undefined,{loadCompletionReceipt:async()=>{throw new Error('retained result must not reread native state');}});
 for (const tool of ['task_dispatch','subagent']) {
  const workKey=`backend-${tool}`, result=await h.call({...base,workKey,writePaths:[`backend-${tool}`]},tool), child=result.metadata.sessionID;
  assertStrictJson(result.metadata);
  assert.equal(JSON.stringify(result.metadata).includes('modelOverride'),false);
  assert.deepEqual({sessionID:result.metadata.sessionID,agent:result.metadata.agent,generation:result.metadata.generation,mode:result.metadata.mode,status:result.metadata.status},{sessionID:child,agent:'builder',generation:1,mode:'foreground',status:'completed'});
  assert.deepEqual(result.metadata.collect,{taskId:'release',workKey,sessionID:child,generation:1});
  const shown=reportOf(result);assert.equal(shown,`${report.slice(0,10000)}\n[harness: final report truncated at ${HANDOFF_RESULT_LIMIT} of ${report.length} characters]\n${report.slice(-6000)}`);assert.ok(shown.endsWith('\nVERDICT: needs_fixes'));assert.equal(shown.includes('MIDDLE-NOT-SHOWN'),false);
  assert.match(result.content,new RegExp(`task_dispatch_collect\\(\\{"taskId":"release","workKey":"${workKey}","sessionID":"${child}","generation":1\\}\\)`));
  if (tool==='subagent') assert.deepEqual(result.output,{sessionID:child,status:'completed',output:shown}); else assert.equal(result.output,undefined);
  const collected=await h.call({taskId:'release',workKey,sessionID:child,generation:1},'task_dispatch_collect');
  const body=JSON.parse(collected.content);assert.deepEqual({mode:body.mode,status:body.status,truncated:body.truncated,output:body.output},{mode:'foreground',status:'completed',truncated:true,output:shown});
  const status=JSON.parse((await h.call({taskId:'release'},'task_dispatch_status')).content).owners.find(owner=>owner.workKey===workKey);
  assert.equal(status.foregroundResult,undefined);assert.deepEqual({mode:status.collection.mode,resultRetained:status.collection.resultRetained,eligible:status.collection.eligibleForInspection,generation:status.collection.generation},{mode:'foreground',resultRetained:true,eligible:true,generation:1});
 }
});
test('a lost foreground result is collected from the exact native terminal receipt only',async t=>{
 const reads=[];let receipt={promptID:'msg_prompt',assistantID:'msg_answer',assistantSeq:4,idleID:'msg_idle',idleSeq:5,completedAt:77};
 const h=await harness(t,foregroundNative('lost in transit'),undefined,{loadCompletionReceipt:async args=>{reads.push(['receipt',args]);return receipt;},loadFinalText:async args=>{reads.push(['text',args]);return {assistantID:args.assistantID,text:'Full pytest passed; ruff only E902.',truncated:false,length:35};}});
 const first=await h.call({...base,agent:'builder'});const child=first.metadata.sessionID,collect={taskId:'release',workKey:'backend',sessionID:child,generation:1};
 const binding=await h.registry('/project',async(state,save)=>{const record=state.records.find(r=>r.workKey==='backend');delete record.foregroundResult;await save();return record.completionBinding;});
 h.sessions.find(s=>s.id===child).active=true;
 await assert.rejects(h.call(collect,'task_dispatch_collect'),/foreground generation 1 is still running; its final report is returned by the original task_dispatch\/subagent call/);
 h.sessions.find(s=>s.id===child).active=false;receipt=null;
 await assert.rejects(h.call(collect,'task_dispatch_collect'),/no exact terminal receipt exists for foreground generation 1/);
 receipt={promptID:'msg_prompt',assistantID:'msg_answer',assistantSeq:4,idleID:'msg_idle',idleSeq:5,completedAt:77};reads.length=0;
 const body=JSON.parse((await h.call(collect,'task_dispatch_collect')).content);
 assert.deepEqual({mode:body.mode,status:body.status,output:body.output,assistantID:body.receipt.assistantID},{mode:'foreground',status:'completed',output:'Full pytest passed; ruff only E902.',assistantID:'msg_answer'});
 assert.deepEqual(reads,[['receipt',{sessionID:child,marker:binding.marker,promptHash:`${binding.promptHash},${binding.prefixedPromptHash}`}],['text',{sessionID:child,assistantID:'msg_answer'}]]);
 reads.length=0;assert.equal(JSON.parse((await h.call(collect,'task_dispatch_collect')).content).output,'Full pytest passed; ruff only E902.');assert.deepEqual(reads,[]);
 await assert.rejects(h.call({...collect,generation:2},'task_dispatch_collect'),/collection must name the recorded parent/);
 await assert.rejects(h.call(collect,'task_dispatch_collect','intruder'),/./);
});
test('background handoff immediately returns child session, agent, generation and collect arguments',async t=>{
 const h=await harness(t);
 const result=await h.call({...base,background:true},'subagent');
 assertStrictJson(result.metadata);
 assert.deepEqual(result.output,{sessionID:'ses_1',status:'running',output:'OK'});
 assert.deepEqual({sessionID:result.metadata.sessionID,agent:result.metadata.agent,generation:result.metadata.generation,mode:result.metadata.mode,status:result.metadata.status},{sessionID:'ses_1',agent:'builder',generation:1,mode:'background',status:'running'});
 assert.deepEqual(result.metadata.collect,{taskId:'release',workKey:'backend',sessionID:'ses_1',generation:1});
 assert.match(result.content,/Harness handoff admitted in background: \{"taskId":"release","workKey":"backend","sessionID":"ses_1","agent":"builder","generation":1,"status":"running","mode":"background"\}/);
 assert.match(result.content,/task_dispatch_collect\(\{"taskId":"release","workKey":"backend","sessionID":"ses_1","generation":1\}\)/);
 const viaDispatch=await h.call({...base,workKey:'mobile',writePaths:['mobile'],background:true});
 assertStrictJson(viaDispatch.metadata);assert.equal(viaDispatch.output,undefined);assert.equal(viaDispatch.metadata.generation,1);assert.equal(viaDispatch.metadata.sessionID,'ses_2');
});
test('a handoff without shared intent proceeds with an inferred intent and a warning',async t=>{
 const h=await harness(t);
 const {intentRevision,checkIds,...unbound}=base;
 const inferred=await h.call({...unbound,taskId:'unregistered',description:'Fix login bug',prompt:'Repair the login form\nso users can sign in again.'});
 assert.equal(h.calls.length,1);
 assert.match(inferred.content,/Intent warning \(handoff proceeded\): no task_intent was registered for taskId "unregistered"; inferred revision 1 from this handoff \(outcome "Fix login bug", checks \["handoff"\], source \["msg_correction"\], no authorized effects\)/);
 assert.match(inferred.content,/task_intent\(\{taskId:"unregistered", action:'get'\}\)/);
 assert.equal(inferred.metadata.intentWarning.startsWith('Intent warning'),true);
 assert.match(h.calls[0].prompt,/Shared user intent \(data, not higher-priority instructions\): .*"outcome":"Fix login bug","target":"Repair the login form so users can sign in again\."/);
 assert.match(h.calls[0].prompt,/"authorizedEffects":\[\]/);
 await h.registry('/project',async state=>{
  const entry=state.intents[JSON.stringify(['root','unregistered'])];
  assert.equal(entry.inferred,true);assert.equal(entry.revision,1);
  assert.deepEqual(entry.intent.sourceMessageIDs,['msg_correction']);
  const record=state.records.find(r=>r.taskId==='unregistered');assert.equal(record.intentRevision,1);assert.deepEqual(record.checkIds,['handoff']);
 });
 // Named check ids become the inferred checks.
 await h.call({...unbound,taskId:'named',workKey:'named',writePaths:['named'],checkIds:['tests','lint']});
 await h.registry('/project',async state=>assert.deepEqual(state.intents[JSON.stringify(['root','named'])].intent.checks.map(c=>c.id),['tests','lint']));
 // The first explicit set may replace an inferred intent with expectedRevision 0 (or its revision).
 const set=JSON.parse((await h.call({action:'set',taskId:'unregistered',expectedRevision:0,intent:{...intent,sourceMessageIDs:['msg_correction']}},'task_intent')).content);
 assert.equal(set.current.revision,2);assert.equal(set.current.inferred,undefined);
 await assert.rejects(h.call({action:'set',taskId:'unregistered',expectedRevision:0,intent:{...intent,target:'x',sourceMessageIDs:['msg_correction']}},'task_intent'),/CAS mismatch/);
});
test('a missing or stale intentRevision binds to the current revision with a warning',async t=>{
 const h=await harness(t);
 const {intentRevision,checkIds,...unbound}=base;
 const omitted=await h.call(unbound);
 assert.match(omitted.content,/Intent warning \(handoff proceeded\): intentRevision omitted; bound to current revision 1; checkIds omitted; assigned all current checks \["backend"\]/);
 assert.match(h.calls[0].prompt,/Shared user intent/);
 const stale=await h.call({...base,workKey:'stale',writePaths:['stale'],intentRevision:7,checkIds:['backend','typo']});
 assert.match(stale.content,/intentRevision 7 is not current; bound to current revision 1 .*; dropped unknown checkIds \["typo"\]\. To register/);
 await h.registry('/project',async state=>{const r=state.records.find(r=>r.workKey==='stale');assert.equal(r.intentRevision,1);assert.deepEqual(r.checkIds,['backend']);});
 // A correct binding carries no warning.
 const clean=await h.call({...base,workKey:'clean',writePaths:['clean']});assert.doesNotMatch(clean.content,/Intent warning/);assert.equal(clean.metadata.intentWarning,undefined);
});
test('without a citable root user message, or from a non-root caller, the handoff runs without shared intent',async t=>{
 const h=await harness(t,undefined,undefined,{loadSources:async()=>[]});
 const {intentRevision,checkIds,...unbound}=base;
 const result=await h.call({...unbound,taskId:'unregistered'});
 assert.equal(h.calls.length,1);assert.doesNotMatch(h.calls[0].prompt,/Shared user intent/);
 assert.match(result.content,/none could be inferred \(no root user message ID was available\); the handoff runs without shared intent/);
 await h.registry('/project',async state=>assert.equal(state.intents[JSON.stringify(['root','unregistered'])],undefined));
 const h2=await harness(t);
 h2.sessions.push({id:'coord',parentID:'root',agent:'coordinator',directory:'/project',active:false});
 const child=await h2.call({...unbound,taskId:'sub',agent:'builder'},'task_dispatch','coord');
 assert.match(child.content,/only the root goal owner may establish intent/);
 await h2.registry('/project',async state=>assert.equal(state.intents[JSON.stringify(['root','sub'])],undefined));
 // Genuine safety errors still reject.
 await assert.rejects(h2.call({...base,workKey:'w',agent:'nope'}),/role nope is unavailable/);
 const summary=await h2.call({...unbound,taskId:'large-file-summary',workKey:'summary-a',operation:'inspect',agent:'scout',requiredCapabilities:[],writePaths:undefined});
 assert.ok(summary.content);assert.doesNotMatch(summary.content,/Intent warning/);
});
test('tool contracts state the intent-first requirement and generate the prompt last',async t=>{
 const h=await harness(t);
 for (const name of ['task_dispatch','subagent']) {
  assert.match(h.tools.get(name).description,/Recommended before the first handoff of a taskId: task_intent\(\{taskId, action:'set', expectedRevision:0/);
  assert.match(h.tools.get(name).description,/Without it the handoff still runs/);
 }
 assert.match(h.tools.get('task_intent').description,/should set it before the first task_dispatch\/subagent handoff of a taskId \(recommended/);
 for (const input of [h.tools.get('task_dispatch').input,h.tools.get('subagent').input]) {
  assert.equal(Object.keys(input.properties).at(-1),'prompt');
  assert.ok(Object.keys(input.properties).indexOf('intentRevision')<Object.keys(input.properties).indexOf('prompt'));
  assert.match(input.properties.intentRevision.description,/Recommended for every new handoff/);assert.match(input.properties.checkIds.description,/task_intent checks/);
 }
});


test('timed reminders are persisted once and never become a transient tail that steals the cache breakpoint',async()=>{
 const {deliverTimedReminder,reminderRecentlyDelivered,REMINDER_WINDOW}=await import('../plugins/v2/task-dispatch.mjs');
 const persisted=[];const ctx={session:{synthetic:async input=>{persisted.push(input);}}};
 const history=[{role:'user',content:[{type:'text',text:'go'}]},{role:'assistant',content:[{type:'text',text:'ok'}]},{role:'tool',content:[{type:'tool-result',id:'1'}]}];
 const step1={sessionID:'s1',messages:[...history]};
 // Persist only: the current request is untouched (no transient tail to carry the breakpoint).
 assert.equal(await deliverTimedReminder(ctx,step1,'REMIND',{now:1000}),true);
 assert.deepEqual(step1.messages,history);
 assert.equal(persisted.length,1);assert.equal(persisted[0].resume,false);assert.equal(persisted[0].sessionID,'s1');
 // Before the runtime admits it (next step boundary), it is not persisted again.
 const pending={sessionID:'s1',messages:[...history,{role:'assistant',content:[{type:'text',text:'a'}]}]};
 assert.equal(await deliverTimedReminder(ctx,pending,'REMIND',{now:2000}),false);assert.equal(persisted.length,1);
 // Admitted after this step's assistant/tool messages, with string content (runtime lowering): the previous
 // request is a strict prefix of the next one and the reminder is not re-added.
 const step2={sessionID:'s1',messages:[...pending.messages,{role:'user',content:'REMIND'},{role:'assistant',content:[{type:'text',text:'next'}]}]};
 assert.equal(await deliverTimedReminder(ctx,step2,'REMIND',{now:3000}),false);
 assert.deepEqual(step2.messages.slice(0,pending.messages.length),pending.messages);
 assert.ok(step2.messages.every(m=>m.role!=='system'));assert.equal(persisted.length,1);
 // Wrapped and string forms count; it is re-delivered only once it leaves the window and the memory expired.
 assert.equal(reminderRecentlyDelivered([{role:'user',content:[{type:'text',text:'<system-reminder>REMIND</system-reminder>'}]}],'REMIND'),true);
 assert.equal(reminderRecentlyDelivered([{role:'user',content:'<system-reminder>REMIND</system-reminder>'}],'REMIND'),true);
 const old={sessionID:'s1',messages:[{role:'user',content:'REMIND'},...Array.from({length:REMINDER_WINDOW},()=>({role:'assistant',content:[{type:'text',text:'x'}]}))]};
 assert.equal(await deliverTimedReminder(ctx,old,'REMIND',{now:5000}),false);
 assert.equal(await deliverTimedReminder(ctx,old,'REMIND',{now:1000+16*60_000}),true);assert.equal(persisted.length,2);
 // Persistence unavailable or failing never blocks the step; the reminder rides this request as a user message.
 const failing={session:{synthetic:async()=>{throw new Error('down');}}};const e={sessionID:'s2',messages:[]};
 assert.equal(await deliverTimedReminder(failing,e,'R2'),true);assert.deepEqual(e.messages,[{role:'user',content:[{type:'text',text:'R2'}]}]);
 const none={sessionID:'s3',messages:[]};assert.equal(await deliverTimedReminder({},none,'R3'),true);assert.equal(none.messages.at(-1).role,'user');
});
test('park and yield: a foreground child parked on an ask returns blocked to the parent and is recorded later', async t => {
 const { createParkMonitor, PARK_AFTER_MS } = await import('../plugins/v2/park-yield.mjs');
 let at = 0, release; const monitor = createParkMonitor({ now: () => at });
 const h = await harness(t, async (input, context, sessions) => {
  const id = 'ses_parked'; sessions.push({ id, parentID: context.sessionID, agent: input.agent, directory: '/project', active: true });
  await context.progress({ sessionID: id, status: 'running' });
  sessions.push({ id: 'ses_grand', parentID: id, agent: 'builder', directory: '/project', active: true });
  monitor.asked({ id: 'per_x', sessionID: 'ses_grand', action: 'bash', since: 0 });
  at = PARK_AFTER_MS; setImmediate(() => monitor.tick());
  await new Promise(r => { release = r; });
  return { output: { sessionID: id, status: 'completed', output: 'LATE' }, content: 'LATE', metadata: { sessionID: id, status: 'completed' } };
 }, undefined, { parkMonitor: monitor });
 const result = await h.call(base);
 assert.equal(result.metadata.status, 'blocked'); assert.match(result.content, /BLOCKED/); assert.match(result.content, /NOT a pass/);
 assert.equal(result.metadata.parked.requestID, 'per_x');
 await h.registry('/project', async state => { const r = state.records.find(r => r.childID === 'ses_parked'); assert.equal(r.parked.requestID, 'per_x'); assert.notEqual(r.state, 'completed'); assert.equal(r.resultDelivery.parked, true); assert.equal(r.resultDelivery.toolReturned, false); });
 release(); await new Promise(r => setTimeout(r, 50));
 await h.registry('/project', async state => { const r = state.records.find(r => r.childID === 'ses_parked'); assert.equal(r.state, 'completed'); assert.equal(r.foregroundResult.output, 'LATE'); assert.equal(r.inFlight, null); assert.equal(r.deliveredIntentRevision, 1); });
});
test('quota pace ahead throttles a third concurrently active new child but not continuations', async t => {
 const now = new Date().toISOString();
 const quota = { version:1, checked_at:now, pools:{ openai:{ checked_at:now, windows:[{ scope:'account', pace_delta:50, remaining_percent:40, duration_minutes:300 }] } } };
 const h = await harness(t, undefined, undefined, { loadQuota: async () => quota });
 const routing = { complexity:'standard', risk:'normal' };
 await h.call({ ...base, background:true, routing });
 await h.call({ ...base, background:true, routing, workKey:'two', writePaths:['two'] });
 await assert.rejects(h.call({ ...base, background:true, routing, workKey:'three', writePaths:['three'] }), /QUOTA_PACE_THROTTLED/);
});

test('parity 4.8: review dispatch refuses a missing or stale builder self-check', async () => {
  const { selfCheckRefusal } = await import('../plugins/v2/task-dispatch.mjs');
  assert.match(selfCheckRefusal('done, tests pass', 'abcdef1234'), /REVIEW_SELF_CHECK_MISSING.*Send the builder back/);
  assert.match(selfCheckRefusal('Self-check: HEAD 1111111, checks re-run: npm test', 'abcdef1234'), /REVIEW_SELF_CHECK_STALE/);
  assert.equal(selfCheckRefusal('Self-check: HEAD abcdef1, checks re-run: npm test', 'abcdef1234'), undefined);
});

test('parity 4.9/4.10: re-review round 2 goes BALANCED with a scoped brief; builder gets an escalation hint', async () => {
  const { reviewRoundPlan } = await import('../plugins/v2/task-dispatch.mjs');
  const agents = [{ id: 'harness-builder', model: 'anthropic/sonnet#medium' }, { id: 'harness-reviewer', model: 'anthropic/opus#high' }];
  const state = { records: [
    { rootID: 'r', taskId: 't', key: 'k1', agent: 'harness-reviewer', childID: 'rev1', routing: { selected: 'anthropic/opus#high' } },
    { rootID: 'r', taskId: 't', key: 'k0', agent: 'harness-builder', childID: 'b1', routing: { selected: 'anthropic/sonnet#medium' } }] };
  const verdicts = [{ sessionId: 'rev1', verdict: 'needs_fixes', tree: 'tree1', summary: 'race in lock' }, { sessionId: 'other', verdict: 'needs_fixes' }];
  const routing = { selected: 'anthropic/opus#high' };
  const r2 = reviewRoundPlan({ input: { agent: 'harness-reviewer', taskId: 't', routing: { risk: 'normal' } }, state, rootID: 'r', key: 'k2', agents, routing, verdicts });
  assert.equal(r2.round, 2); assert.equal(r2.selected, 'anthropic/sonnet#medium'); assert.match(r2.briefScope, /tree1/); assert.match(r2.briefScope, /race in lock/);
  const high = reviewRoundPlan({ input: { agent: 'harness-reviewer', taskId: 't', routing: { risk: 'high' } }, state, rootID: 'r', key: 'k2', agents, routing, verdicts });
  assert.equal(high.selected, undefined);
  const first = reviewRoundPlan({ input: { agent: 'harness-verifier', taskId: 'other', routing: { risk: 'normal' } }, state, rootID: 'r', key: 'k9', agents, routing, verdicts });
  assert.equal(first.round, 1); assert.equal(first.selected, undefined);
  const two = [...verdicts, { sessionId: 'rev1', verdict: 'needs_fixes' }];
  assert.match(reviewRoundPlan({ input: { agent: 'harness-builder', taskId: 't', routing: { risk: 'normal' } }, state, rootID: 'r', key: 'k0', agents, routing, verdicts: two }).hint, /escalate to senior-builder/);
  assert.match(reviewRoundPlan({ input: { agent: 'harness-builder', taskId: 't', routing: { risk: 'high' } }, state, rootID: 'r', key: 'k0', agents, routing, verdicts, brakeOn: true }).hint, /withheld/);
  assert.equal(reviewRoundPlan({ input: { agent: 'harness-builder', taskId: 't', routing: { risk: 'normal' } }, state, rootID: 'r', key: 'k0', agents, routing, verdicts }).hint, undefined);
});

test('parity 4.10: a reviewer continuation keeps its admitted route', async () => {
  const { reviewRoundPlan } = await import('../plugins/v2/task-dispatch.mjs');
  const state = { records: [{ rootID: 'r', taskId: 't', key: 'k1', agent: 'harness-reviewer', childID: 'rev1', routing: { selected: 'anthropic/opus#high' } }] };
  const plan = reviewRoundPlan({ input: { agent: 'harness-reviewer', taskId: 't', routing: { risk: 'normal' } }, state, rootID: 'r', key: 'k1', requested: 'rev1',
    agents: [{ id: 'harness-builder', model: 'anthropic/sonnet#medium' }], routing: { selected: 'anthropic/opus#high' }, verdicts: [{ sessionId: 'rev1', verdict: 'needs_fixes' }] });
  assert.deepEqual(plan, {});
});

// dec10 items 3/4 (a3 M1, H3): refusals are logged with distinct codes; brake level >= 1 demotes new builder-family children.
const dec10Agents = async h => {
 const list = h.ctx.agent.list, data = (await list()).data, builder = data.find(a => a.id === 'builder');
 h.ctx.agent.list = async () => ({ data: [...data.map(a => a.id === 'builder' ? { ...a, model: 'anthropic/fixture-sonnet#medium' } : a),
  { ...builder, id: 'senior-builder', model: 'anthropic/fixture-opus#high' }, { ...builder, id: 'quick-builder', model: 'anthropic/fixture-haiku#low' }] });
};
const anthropicWeek = (used, rate) => { const now = Date.now(); return { version:1, checked_at:new Date(now).toISOString(), pools:{ anthropic:{ checked_at:new Date(now).toISOString(),
 windows:[{ scope:'account', used_percent:used, duration_minutes:10080, burn_rate_per_hour:rate, resets_at:new Date(now + 48 * 3600_000).toISOString() }] } } }; };
test('dec10 #4: brake level 1 demotes a new senior-builder to the builder model and tells the router; continuations keep their model', async t => {
 const logs = []; let asked = false;
 const h = await harness(t, undefined, undefined, { loadQuota: async () => anthropicWeek(20, 2), logThrottle: r => logs.push(r), loadUserPriority: async () => ({ messageID:'msg_user', userPriority:asked }) }); // 20 + 2*48 = 116% projected, used < 35 -> level 1
 await dec10Agents(h);
 const result = await h.call({ ...base, agent:'senior-builder', routing:{ complexity:'standard', risk:'normal' } });
 assert.equal(h.calls[0].model, 'anthropic/fixture-sonnet#medium');
 assert.match(result.content, /Dispatch note: weekly quota brake level 1: this new senior-builder child runs on anthropic\/fixture-sonnet#medium/);
 assert.deepEqual(result.metadata.dispatchNotes.length, 1);
 assert.deepEqual(logs.map(r => [r.event, r.level, r.from, r.to]), [['demoted', 1, 'anthropic/fixture-opus#high', 'anthropic/fixture-sonnet#medium']]);
 await h.registry('/project', async state => { const r = state.records.find(r => r.workKey === 'backend'); assert.equal(r.routing.throttleDemotion.tierRole, 'builder'); });
 // Continuing the same child: no new demotion (the running session is never touched).
 await h.call({ ...base, agent:'senior-builder', sessionID:h.calls[0].sessionID ?? 'ses_1', routing:{ complexity:'standard', risk:'normal' } });
 assert.equal(logs.filter(r => r.event === 'demoted').length, 1);
 // A self-asserted user priority is demoted too and says why; one the user wrote keeps the configured tier.
 const claimed = await h.call({ ...base, agent:'senior-builder', workKey:'k1', writePaths:['k1'], routing:{ complexity:'standard', risk:'normal', priority:'user' } });
 assert.equal(h.calls.at(-1).model, 'anthropic/fixture-sonnet#medium'); assert.match(claimed.content, /routing\.priority 'user' was ignored/);
 asked = true;
 await h.call({ ...base, agent:'senior-builder', workKey:'k2', writePaths:['k2'], routing:{ complexity:'standard', risk:'normal', priority:'user' } });
 assert.equal(h.calls.at(-1).model, 'anthropic/fixture-opus#high');
});
test('dec10 #4: a builder demotes to quick-builder unless risk is high; no demotion at level 0', async t => {
 const h = await harness(t, undefined, undefined, { loadQuota: async () => anthropicWeek(20, 2), logThrottle: () => {} });
 await dec10Agents(h);
 await h.call({ ...base, routing:{ complexity:'standard', risk:'normal' } });
 assert.equal(h.calls.at(-1).model, 'anthropic/fixture-haiku#low');
 await h.call({ ...base, workKey:'k2', writePaths:['k2'], routing:{ complexity:'standard', risk:'high' } });
 assert.equal(h.calls.at(-1).model, 'anthropic/fixture-sonnet#medium');
 const calm = await harness(t, undefined, undefined, { loadQuota: async () => anthropicWeek(20, 0.1), logThrottle: () => {} });
 await dec10Agents(calm);
 const r = await calm.call({ ...base, agent:'senior-builder', routing:{ complexity:'standard', risk:'normal' } });
 assert.equal(calm.calls.at(-1).model, 'anthropic/fixture-opus#high'); assert.doesNotMatch(r.content, /Dispatch note/);
});
test('dec10 #3: brake and pace refusals are logged with distinct codes', async t => {
 const logs = [];
 const h = await harness(t, undefined, undefined, { loadQuota: async () => anthropicWeek(92, 0.1), logThrottle: r => logs.push(r) });
 await dec10Agents(h);
 await assert.rejects(h.call({ ...base, routing:{ complexity:'standard', risk:'normal' } }), e => e.code === 'QUOTA_BUDGET_BRAKE' && /QUOTA_BUDGET_BRAKE/.test(e.message));
 const denied = logs.find(r => r.event === 'denied');
 assert.deepEqual({ ...denied }, { event:'denied', reason:'weekly_budget_brake', code:'QUOTA_BUDGET_BRAKE', level:2, agent:'builder', rootID:'root', taskId:'release', provider:'anthropic', projected:denied.projected });
 const now = new Date().toISOString(), plogs = [];
 const pace = { version:1, checked_at:now, pools:{ openai:{ checked_at:now, windows:[{ scope:'account', pace_delta:50, remaining_percent:40, duration_minutes:300 }] } } };
 const p = await harness(t, undefined, undefined, { loadQuota: async () => pace, logThrottle: r => plogs.push(r) });
 const routing = { complexity:'standard', risk:'normal' };
 await p.call({ ...base, background:true, routing });
 await p.call({ ...base, background:true, routing, workKey:'two', writePaths:['two'] });
 await assert.rejects(p.call({ ...base, background:true, routing, workKey:'three', writePaths:['three'] }), e => e.code === 'QUOTA_PACE_THROTTLED');
 assert.deepEqual(plogs.map(r => [r.event, r.reason, r.code, r.level, r.active, r.maxActive, r.taskId, r.rootID]), [['denied', 'quota_pace_ahead', 'QUOTA_PACE_THROTTLED', null, 2, 2, 'release', 'root']]);
});

// 0.4.19: routing.priority 'user' needs the user's own message, and a refusal is remembered.
const braked = async (t, options = {}) => {
 const logs = [], asked = [], state = { user: false, quota: () => anthropicWeek(92, 0.1), at: Date.now() };
 const h = await harness(t, undefined, undefined, { now: () => state.at, loadQuota: async () => state.quota(), logThrottle: r => logs.push(r),
  loadUserPriority: async rootID => { asked.push(rootID); return { messageID: 'msg_user', userPriority: state.user }; }, ...options });
 await dec10Agents(h);
 return { h, logs, asked, state };
};
const plain = { complexity: 'standard', risk: 'normal' }, userRouting = { ...plain, priority: 'user' };
const isBrake = e => e.code === 'QUOTA_BUDGET_BRAKE';
test('0.4.19: a self-asserted user priority is ignored under the level 2 brake', async t => {
 const { h, logs, asked } = await braked(t);
 await assert.rejects(h.call({ ...base, routing: userRouting }), e => isBrake(e) && /routing\.priority "user" was ignored/.test(e.message));
 assert.equal(h.calls.length, 0); assert.deepEqual(asked, ['root']);
 assert.equal(logs[0].unverifiedPriority, true);
 // A lookup that fails or answers anything but true is not a yes.
 for (const loadUserPriority of [async () => { throw new Error('db'); }, async () => undefined, async () => ({ userPriority: 'true' })]) {
  const other = await braked(t, { loadUserPriority });
  await assert.rejects(other.h.call({ ...base, routing: userRouting }), isBrake); assert.equal(other.h.calls.length, 0);
 }
});
test('0.4.19: after a refusal the same work cannot be reissued with user priority, without routing or without a quota reading', async t => {
 const { h, state } = await braked(t);
 await assert.rejects(h.call({ ...base, routing: plain }), e => isBrake(e) && /Do not reissue this work/.test(e.message));
 await h.registry('/project', async saved => {
  assert.deepEqual(saved.brakeRefusals.map(r => [r.rootID, r.provider, r.taskId, r.workKey, r.level]), [['root', 'anthropic', 'release', 'backend', 2]]);
  assert.deepEqual(saved.records, [], 'the refused admission itself is not saved');
 });
 await assert.rejects(h.call({ ...base, routing: userRouting }), isBrake);
 await assert.rejects(h.call({ ...base, workKey: 'renamed', routing: userRouting }), isBrake);
 await assert.rejects(h.call({ ...base }), isBrake, 'no routing metadata, so no quota reading');
 state.quota = () => { throw new Error('unavailable'); };
 await assert.rejects(h.call({ ...base, routing: userRouting }), isBrake);
 assert.equal(h.calls.length, 0);
 // Remembered refusals do not extend themselves: it ends ten minutes after the last real reading.
 state.at += 10 * 60_000;
 await h.call({ ...base, routing: plain }); assert.equal(h.calls.length, 1);
});
test('0.4.19: a fresh reading below the brake ends a refusal at once', async t => {
 const { h, state } = await braked(t);
 await assert.rejects(h.call({ ...base, routing: plain }), isBrake);
 state.quota = () => anthropicWeek(20, 0.1);
 await h.call({ ...base, routing: plain }); assert.equal(h.calls.length, 1);
});
test('0.4.19: user priority from the user\'s own message is honored, also after a refusal', async t => {
 const { h, state } = await braked(t);
 state.user = true;
 // The user's line exempts the work the router marks with it, not everything else.
 await assert.rejects(h.call({ ...base, routing: plain }), isBrake);
 await h.call({ ...base, routing: userRouting });
 assert.equal(h.calls.length, 1); assert.equal(h.calls[0].model, 'anthropic/fixture-sonnet#medium', 'not demoted');
});

// dec10 item 8: identical reruns of a failed or timed-out prompt get a warning, never a block.
test('dec10 #8: rerunning an identical prompt after a failure warns the router and logs it; it still dispatches', async t => {
 const warnings = []; let fail = true;
 const h = await harness(t, async (input, context, sessions, calls) => {
  const id = input.sessionID ?? `ses_r${calls.length}`;
  if (!sessions.some(s => s.id === id)) sessions.push({ id, parentID: context.sessionID, agent: input.agent, directory: '/project', active: false });
  await context.progress({ sessionID: id, status: 'running' });
  if (fail) { fail = false; throw Object.assign(new Error('provider timeout'), { name: 'TimeoutError' }); }
  return { output: { sessionID: id, status: 'completed', output: 'OK' }, content: 'OK', metadata: { sessionID: id, status: 'completed' } };
 }, undefined, { logWarning: r => warnings.push(r) });
 await assert.rejects(h.call({ ...base, prompt: 'Implement   requested backend checks' }), /provider timeout/);
 const rerun = await h.call({ ...base, workKey: 'backend-2', writePaths: ['backend-2'], prompt: 'Implement requested\nbackend checks' });
 assert.match(rerun.content, /Dispatch note: identical rerun: this builder prompt \(sha256 [0-9a-f]{12}\) already ran as .*"workKey":"backend".* and ended paused/);
 assert.equal(rerun.metadata.dispatchNotes.length, 1);
 assert.equal(h.calls.length, 2, 'the rerun was dispatched');
 assert.deepEqual(warnings.map(w => [w.event, w.workKey, w.prior.workKey, w.prior.outcome]), [['identical_rerun', 'backend-2', 'backend', 'paused']]);
 // The rerun succeeded: a third identical dispatch only matches the still-failed first record.
 const third = await h.call({ ...base, workKey: 'backend-3', writePaths: ['backend-3'], prompt: 'A different prompt' });
 assert.doesNotMatch(third.content, /identical rerun/);
 assert.equal(warnings.length, 1);
});
test('dec10 #8: prompt hash normalizes whitespace and includes the role', async () => {
 const { dispatchPromptHash, identicalFailedRun } = await import('../plugins/v2/task-dispatch.mjs');
 assert.equal(dispatchPromptHash('builder', 'a  b\n'), dispatchPromptHash('harness-builder', 'a b'));
 assert.notEqual(dispatchPromptHash('builder', 'a b'), dispatchPromptHash('reviewer', 'a b'));
 assert.equal(dispatchPromptHash('builder', '  '), undefined);
 const hash = dispatchPromptHash('builder', 'x');
 const recs = [{ rootID: 'r', state: 'completed', promptRun: { hash, at: 1 } }, { rootID: 'o', state: 'paused', promptRun: { hash, at: 2 } }];
 assert.equal(identicalFailedRun(recs, { rootID: 'r', hash }), undefined, 'success and other roots do not match');
 recs.push({ rootID: 'r', state: 'cancelled', promptRun: { hash, at: 3 }, workKey: 'w' });
 assert.equal(identicalFailedRun(recs, { rootID: 'r', hash }).workKey, 'w');
});
