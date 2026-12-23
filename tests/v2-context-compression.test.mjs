import './setup-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOutputStore, installContextCompression, compressionKind } from '../plugins/v2/context-compression.mjs';
import { compactToolText } from '../plugins/v2/result-compactor.mjs';
const source = JSON.stringify(Array.from({length: 100}, (_, i) => ({very_long_name_for_identifier:i,very_long_name_for_status:'ready'})), null, 2);
const base = {sessionID:'session',messageID:'message',id:'call',tool:'execute',input:{}};
const quietDiagnostics={record:()=>{}};
async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'harness-compression-'));
  t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const hooks={}; await installContextCompression({tool:{hook:async(name,fn)=>{hooks[name]=fn;}}}, {save:createOutputStore(directory, options),diagnostics:quietDiagnostics});
  return {directory,hooks,before:e=>hooks['execute.before'](e),after:e=>hooks['execute.after'](e)};
}
test('root projection is persisted only after originals exist; output and metadata unchanged',async t=>{
  const f=await fixture(t), output={rows:source}, metadata={exit:0,truncated:false};
  const e={...base,status:'completed',result:{content:source,output,metadata}};
  await f.before(e);await f.after(e);
  assert.match(e.result.content,/harness compacted/);assert.equal(e.result.output,output);assert.equal(e.result.metadata,metadata);
  const [dir]=(await fs.readdir(f.directory)).filter(x=>!x.startsWith('.'));
  assert.equal(await fs.readFile(path.join(f.directory,dir,'original.txt'),'utf8'),source);
  const chunks=await fs.readFile(path.join(f.directory,dir,'chunks.jsonl'),'utf8');
  assert.equal(chunks.trimEnd().split('\n').map(JSON.parse).join(''),source);
  assert.equal((await fs.stat(path.join(f.directory,dir,'original.txt'))).mode & 0o777,0o600);
  const save=createOutputStore(f.directory); assert.equal(await save(e,0,source,compactToolText(source,'json')),e.result.content);
  assert.equal((await fs.readdir(f.directory)).length,1); // Restart/idempotent store.
});
test('CodeMode nesting and concurrent leaves retain fallback text until outer completion',async t=>{
 const f=await fixture(t), root={...base,status:'completed',result:{content:[{type:'text',text:source},{type:'file',uri:'example',mime:'image/png'}]}};
 const a={...base,tool:'grep',status:'completed',result:{content:source}}, b={...a,tool:'glob',result:{content:source}};
 await f.before(root);await f.before(a);await f.before(b);await f.after(b);await f.after(a);
 assert.equal(a.result.content,source);assert.equal(b.result.content,source);await f.after(root);
 assert.match(root.result.content[0].text,/harness compacted/);assert.equal(root.result.content[1].uri,'example');
});
test('errors, protected tools, unknown tools and missing before stay unchanged',async t=>{
 const f=await fixture(t);
 for(const tool of ['read','patch','task_dispatch','external_tool']) {
  const e={...base,tool,status:'completed',result:{content:source}}; await f.before(e);await f.after(e);assert.equal(e.result.content,source);
 }
 const error=new Error('permission denied'), e={...base,status:'error',error};await f.before(e);await f.after(e);assert.equal(e.error,error);
 const bare={...base,status:'completed',result:{content:source}};await f.after(bare);assert.equal(bare.result.content,source);
 assert.deepEqual(await fs.readdir(f.directory),[]);
});
test('built-in native agents bypass optional output compression',async t=>{
 const f=await fixture(t),e={...base,agent:'explore',status:'completed',result:{content:source}};
 await f.before(e);await f.after(e);assert.equal(e.result.content,source);
});
test('storage failure and capacity pressure preserve originals without fallback',async t=>{
 const f=await fixture(t,{maxRecords:0}); const e={...base,status:'completed',result:{content:source}};await f.before(e);await f.after(e);assert.equal(e.result.content,source);
 await installContextCompression({tool:{hook:async(n,fn)=>{f.hooks[n]=fn;}}},{save:async()=>{throw Error('disk unavailable');},diagnostics:quietDiagnostics});
 await f.before(e);await f.after(e);assert.equal(e.result.content,source);
});
test('serialized chunk lines survive native read line clamps and Unicode boundaries',async t=>{
 const f=await fixture(t), original=('"\\\t\r\u0001😀 words '.repeat(20)+'\n').repeat(80);
 const projected=await createOutputStore(f.directory)(base,0,original,compactToolText(original,'shell'));
 assert.ok(projected);
 const [dir]=await fs.readdir(f.directory), lines=(await fs.readFile(path.join(f.directory,dir,'chunks.jsonl'),'utf8')).trimEnd().split('\n');
 assert.ok(lines.every(x=>x.length<=1800));assert.equal(lines.map(JSON.parse).join(''),original);
});
test('only uncomplicated test/build commands get log deduplication',()=>{
 assert.equal(compressionKind({...base,tool:'shell',input:{command:'npm test -- foo'}}),'shell');
 for(const command of ['cat source.ts','npm test; cat file','npm test | cat','npm test > file']) assert.equal(compressionKind({...base,tool:'shell',input:{command}}),'json');
 assert.equal(compressionKind({...base,tool:'shell',input:{command:'git diff --cached src/app.ts'}}),'diff');
 for(const command of ['git diff; cat secret', 'git diff | less', 'git diff > patch']) assert.equal(compressionKind({...base,tool:'shell',input:{command}}),'json');
});
test('native MCP namespace registrations receive JSON-only projection',async()=>{
 const hooks={}; await installContextCompression({mcp:{transform:async fn=>fn({list:()=>[['example-server',{}]]})},tool:{list:async()=>[{name:'list_records',options:{namespace:'example-server'}}],hook:async(n,fn)=>{hooks[n]=fn;}}},{save:async(_e,_i,_o,c)=>c.text,diagnostics:quietDiagnostics});
 const e={...base,tool:'example-server_list_records',status:'completed',result:{content:source,output:{unchanged:true}}};
 await hooks['execute.before'](e);await hooks['execute.after'](e);assert.notEqual(e.result.content,source);assert.deepEqual(e.result.output,{unchanged:true});
});
test('terminal events release interrupted or declined root tracking',async()=>{
 const hooks={}; let send;
 const ctx={tool:{hook:async(n,fn)=>{hooks[n]=fn;}},event:{subscribe:async function*(){yield await new Promise(resolve=>{send=resolve;});}}};
 const stop=await installContextCompression(ctx,{save:async(_e,_i,_o,c)=>c.text,diagnostics:quietDiagnostics});
 await hooks['execute.before'](base);await hooks['execute.before']({...base,tool:'read'});
 send({type:'session.tool.failed',data:{sessionID:base.sessionID,assistantMessageID:base.messageID,id:base.id,executed:false}});
 await new Promise(resolve=>setImmediate(resolve));
 const e={...base,status:'completed',result:{content:source}};await hooks['execute.before'](e);await hooks['execute.after'](e);assert.notEqual(e.result.content,source);stop();
});
test('native rendered chunk lines reconstruct original after stripping read decorations',async t=>{
 const f=await fixture(t);await createOutputStore(f.directory)(base,0,source,compactToolText(source,'json'));
 const [dir]=await fs.readdir(f.directory),lines=(await fs.readFile(path.join(f.directory,dir,'chunks.jsonl'),'utf8')).trimEnd().split('\n');
 // Mirrors native read toModelContent: header, numbered lines, optional footer.
 const rendered=['Read file chunks.jsonl, lines 1-'+lines.length,...lines.map((x,i)=>`${i+1}: ${x}`)].join('\n');
 assert.equal(rendered.split('\n').filter(x=>/^\d+: /.test(x)).map(x=>JSON.parse(x.replace(/^\d+: /,''))).join(''),source);
});
test('directory sync failure never publishes a retrieval marker',async t=>{
 const io={...fs,open:async(file,flags,...args)=>{
  const handle=await fs.open(file,flags,...args);if(flags==='r')return {sync:async()=>{throw Error('fsync unavailable');},close:()=>handle.close()};return handle;
 }};
 const f=await fixture(t,{io}),e={...base,status:'completed',result:{content:source}};
 await f.before(e);await f.after(e);assert.equal(e.result.content,source);assert.equal((await fs.readdir(f.directory)).length,0);
});
test('late MCP registration is discovered and catalog errors leave results intact',async()=>{
 const hooks={};let catalog=[];
 await installContextCompression({mcp:{transform:async fn=>fn({list:()=>[['late',{}]]})},tool:{list:async()=>{if(!catalog)throw Error('reload');return catalog;},hook:async(n,fn)=>{hooks[n]=fn;}}},{save:async(_e,_i,_o,c)=>c.text,diagnostics:quietDiagnostics});
 catalog=[{name:'query',options:{namespace:'late'}}];
 const run=async()=>{const e={...base,tool:'late_query',status:'completed',result:{content:source}};await hooks['execute.before'](e);await hooks['execute.after'](e);return e.result.content;};
 assert.notEqual(await run(),source);catalog=null;assert.equal(await run(),source);
});
test('compression is independent of model family, provider metadata and inference APIs',async()=>{
 // Synthetic routes verify the shared hook contract, not live provider support.
 const hooks={},ctx={tool:{hook:async(n,fn)=>{hooks[n]=fn;}}};
 for(const name of ['aisdk','provider','auth']) Object.defineProperty(ctx,name,{get(){throw Error('compression must not access inference or authentication');}});
 const stop=await installContextCompression(ctx,{save:async(_e,_i,_o,c)=>c.text,diagnostics:quietDiagnostics});
 const projections=[];
 for(const family of ['codex','claude','gemini','local-model','future-family']) {
  const output={original:source},metadata={exit:0};
  const e={...base,id:family,agent:`${family}-worker`,status:'completed',result:{content:source,output,metadata}};
  // Native tool hooks don't require model/provider fields. Future additions must
  // not turn this shared optimization into a provider-specific admission path.
  for(const name of ['model','provider','reasoningEffort']) Object.defineProperty(e,name,{get(){throw Error('compression must not depend on routing metadata');}});
  await hooks['execute.before'](e);await hooks['execute.after'](e);
  assert.notEqual(e.result.content,source);assert.equal(e.result.output,output);assert.equal(e.result.metadata,metadata);
  projections.push(e.result.content);
 }
 assert.equal(new Set(projections).size,1);stop();
});
test('diagnostics classify skips and publication without retaining tool text',async()=>{
 const hooks={}, events=[];
 await installContextCompression({tool:{hook:async(n,fn)=>{hooks[n]=fn;}}},{save:async(_e,_i,_o,c)=>c.text,diagnostics:{record:event=>events.push(event)}});
 const prepared={...base,status:'completed',result:{content:source}};
 await hooks['execute.before'](prepared);await hooks['execute.after'](prepared);
 const unsupported={...base,id:'read',tool:'read',status:'completed',result:{content:source}};
 await hooks['execute.before'](unsupported);await hooks['execute.after'](unsupported);
 const short={...base,id:'short',status:'completed',result:{content:'small'}};
 await hooks['execute.before'](short);await hooks['execute.after'](short);
 assert.deepEqual(events.map(x=>x.reason),['prepared','protected_tool','below_minimum']);
 assert.equal(events[1].originalChars,source.length);
 assert.equal(unsupported.result.content,source);
 const receipt={...base,id:'collection',tool:'task_dispatch_collect',status:'completed',result:{content:source}};
 await hooks['execute.before'](receipt);await hooks['execute.after'](receipt);
 assert.equal(receipt.result.content,source);assert.equal(events.at(-1).reason,'protected_tool');
 assert.ok(events.every(x=>Number.isInteger(x.processingMs) && !Object.values(x).includes(source)));
});
test('observer and diagnostics failures preserve native output',async()=>{
 const hooks={}, e={...base,status:'completed',result:{content:source}};
 await installContextCompression({event:{subscribe:async function*(){throw Error('observer unavailable');}},tool:{hook:async(n,fn)=>{hooks[n]=fn;}}},{save:async(_e,_i,_o,c)=>c.text,diagnostics:{record:()=>{throw Error('telemetry unavailable');}}});
 await hooks['execute.before'](e);await hooks['execute.after'](e);
 assert.notEqual(e.result.content,source);
});
test('native snapshot retrieval is counted without persisting requested paths',async t=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'harness-compression-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const hooks={}, events=[];
 const ctx={tool:{hook:async(n,fn)=>{hooks[n]=fn;}}};
 await installContextCompression(ctx,{save:createOutputStore(directory),snapshotDirectory:directory,diagnostics:{record:event=>events.push(event)}});
 const e={...base,status:'completed',result:{content:source}};await hooks['execute.before'](e);await hooks['execute.after'](e);
 const [record]=await fs.readdir(directory);const chunks=path.join(directory,record,'chunks.jsonl');
 const read={...base,id:'read',tool:'read',input:{path:chunks},status:'completed',result:{content:'native read result'}};
 await hooks['execute.before'](read);await hooks['execute.after'](read);
 assert.equal(events.filter(x=>x.type==='native_original_retrieval').length,1);
 assert.ok(events.every(x=>!JSON.stringify(x).includes(chunks)));
});
test('diff preview marker is honest and the saved snapshot remains exact',async t=>{
 const f=await fixture(t);
 const hunk=file=>`diff --git a/${file} b/${file}\nindex 123..456 100644\n--- a/${file}\n+++ b/${file}\n@@ -1,101 +1,101 @@\n`+Array.from({length:50},(_,i)=>` unchanged context ${i} that is long enough to omit\n`).join('')+'-old required line\n+new required line\n'+Array.from({length:50},(_,i)=>` unchanged trailing context ${i} that is long enough to omit\n`).join('');
 const original=hunk('one.txt')+hunk('two.txt');
 const e={...base,tool:'shell',input:{command:'git diff --cached'},status:'completed',result:{content:original}};
 await f.before(e);await f.after(e);
 assert.match(e.result.content,/diff-context-preview; unchanged context omitted; every file, hunk, and changed line retained; this preview is not an applyable patch/);
 assert.match(e.result.content,/-old required line/);assert.match(e.result.content,/\+new required line/);
 const [record]=(await fs.readdir(f.directory)).filter(x=>!x.startsWith('.'));
 assert.equal(await fs.readFile(path.join(f.directory,record,'original.txt'),'utf8'),original);
});
test('large native grep receives a bounded, recoverable preview with exact omission counts',async t=>{
 const f=await fixture(t);
 const lines=['Found 2100 matches'];
 for(let i=0;i<700;i++) lines.push(`/workspace/src/feature-${i}.ts:`,`  Line ${i * 3 + 1}: match ${i}-a with enough text to make this result large`, `  Line ${i * 3 + 2}: match ${i}-b with enough text to make this result large`, `  Line ${i * 3 + 3}: match ${i}-c with enough text to make this result large`,'');
 const original=lines.join('\n');
 const e={...base,tool:'grep',input:{pattern:'private-token-value'},status:'completed',result:{content:original}};
 await f.before(e);await f.after(e);
 assert.ok(original.length > 150 * 1024);
 assert.match(e.result.content,/harness search-preview; native grep reported 2100 matches/);
 assert.match(e.result.content,/showing 64 matching lines in 22 files; omitted 2036 matching lines and 678 files/);
 assert.match(e.result.content,/Narrow with a more specific path or pattern/);
 assert.match(e.result.content,/this search preview omits results; the exact native original is saved for retrieval/);
 assert.doesNotMatch(e.result.content,/all values\/entries retained|every file, hunk, and changed line retained/);
 assert.ok(e.result.content.length < 16 * 1024);
 const [record]=(await fs.readdir(f.directory)).filter(x=>!x.startsWith('.'));
 assert.equal(await fs.readFile(path.join(f.directory,record,'original.txt'),'utf8'),original);
 const metadata=await fs.readFile(path.join(f.directory,record,'metadata.json'),'utf8');
 assert.ok(!metadata.includes('private-token-value'));
});
test('narrow and unrecognized grep/glob results retain native output',async t=>{
 const f=await fixture(t);
 const narrow=['Found 2 matches','/workspace/src/a.ts:','  Line 3: alpha','','/workspace/src/b.ts:','  Line 9: beta',''].join('\n');
 const unrecognized=Array.from({length:500},(_,i)=>`result ${i}: arbitrary non-native output`).join('\n');
 for(const [tool,content] of [['grep',narrow],['grep',unrecognized],['glob',unrecognized]]) {
  const e={...base,id:`${tool}-${content.length}`,tool,status:'completed',result:{content}};
  await f.before(e);await f.after(e);assert.equal(e.result.content,content);
 }
});
test('large native glob receives a bounded file preview',async t=>{
 const f=await fixture(t);
 const original=Array.from({length:600},(_,i)=>`/shard-${i}/generated-file-${i}.ts`).join('\n');
 const e={...base,tool:'glob',status:'completed',result:{content:original}};
 await f.before(e);await f.after(e);
 assert.match(e.result.content,/native glob returned 600 files; showing 24; omitted 576 files/);
 assert.match(e.result.content,/Narrow with a more specific path or pattern/);
 assert.match(e.result.content,/this search preview omits results; the exact native original is saved for retrieval/);
 assert.doesNotMatch(e.result.content,/all values\/entries retained|every file, hunk, and changed line retained/);
 assert.ok(e.result.content.length < 16 * 1024);
 const [record]=(await fs.readdir(f.directory)).filter(x=>!x.startsWith('.'));
 assert.equal(await fs.readFile(path.join(f.directory,record,'original.txt'),'utf8'),original);
});
test('diagnostics distinguish capacity from unprofitable projections',async t=>{
 const f=await fixture(t),reasons=[];
 const original=source,c=compactToolText(source,'json');
 assert.equal(await createOutputStore(f.directory,{maxRecords:0})(base,0,original,c,r=>reasons.push(r)),undefined);
 assert.equal(reasons.at(-1),'store_record_limit');
 assert.equal(await createOutputStore(f.directory)(base,0,original,{...c,text:original},r=>reasons.push(r)),undefined);
 assert.equal(reasons.at(-1),'no_net_saving');
});

test('structured shell commands are classified narrowly as search or git summaries',()=>{
 const kind=command=>compressionKind({...base,tool:'shell',input:{command}});
 for(const command of ['rg -n "foo(bar" src','grep -rn TODO . 2>/dev/null','git grep -n createStore']) assert.equal(kind(command),'search',command);
 for(const command of ['git status','git status --short && git diff --stat && git log --oneline -20','git -C repo status; echo ---; git log --format="%h %s" -n 30','git diff --stat HEAD~3','git show --stat HEAD','git log --stat -5']) assert.equal(kind(command),'git',command);
 for(const command of ['rg foo | head','rg x > out','grep -rn $HOME .','git status | head','git status && git diff','git log -p','git show HEAD','git status; cat .env']) assert.equal(kind(command),'json',command);
 assert.equal(kind('git diff --cached src/app.ts'),'diff');
});
test('near-miss structured results are now prepared, with a retrieval marker; protected tools stay verbatim',async t=>{
 const f=await fixture(t), reasons=[], hooks={};
 await installContextCompression({tool:{hook:async(n,fn)=>{hooks[n]=fn;}}},{save:createOutputStore(f.directory),diagnostics:{record:e=>reasons.push([e.reason,e.strategy])}});
 const rows=Array.from({length:40},(_,i)=>`{"id":"dispatch_${i}_7c1e","status":"${i===12?'failed':'completed'}","agent":"harness-builder","model":"anthropic/claude-sonnet-5-6","tokens":${4000+i}${i===12?',"error":"provider quota exhausted: retry after 2026-11-19T18:00Z"':''}}`);
 const status=`{"state":"ok","quota":{"remaining_percent":41,"reset_ms":1763577600000},"dispatches":[${rows.join(',')}]}`;
 const grep=Array.from({length:110},(_,i)=>`src/feature-${i%11}/handler.ts:${i+10}:  if (!request.session) throw new SessionError('missing session');`).join('\n');
 const git=['On branch main','Changes not staged for commit:',...Array.from({length:100},(_,i)=>`\tmodified:   plugins/v2/generated-file-${i}.mjs`),'',' 100 files changed, 900 insertions(+), 12 deletions(-)'].join('\n');
 const cases=[['execute',{},status,'status-json'],['shell',{command:'rg -n "request.session" src'},grep,'grep-groups'],['shell',{command:'git status && git diff --shortstat'},git,'git-summary']];
 for(const [tool,input,content,strategy] of cases){
  assert.ok(content.length>=4096&&content.length<16*1024,strategy);
  // Before this change these shell outputs were classified 'json' and the status JSON was already minified: no useful projection.
  if(tool==='shell') assert.equal(compactToolText(content,'json'),undefined);
  else assert.equal(JSON.stringify(JSON.parse(content)),content);
  const e={...base,id:strategy,tool,input,status:'completed',result:{content}};
  await hooks['execute.before'](e);await hooks['execute.after'](e);
  assert.deepEqual(reasons.at(-1),['prepared',strategy]);
  assert.ok(e.result.content.includes(`\n[harness compacted ${strategy}; this `));
  assert.match(e.result.content,/the exact original is saved for retrieval\. Original: native read \/\S+\/chunks\.jsonl offset=1 limit=3; /);
 }
 const statusOut=reasons.length;
 assert.ok((await fs.readdir(f.directory)).filter(x=>!x.startsWith('.')).length===3);
 for(const tool of ['task_dispatch_status','read','task_outcome']){
  const e={...base,id:`p-${tool}`,tool,status:'completed',result:{content:status}};
  await hooks['execute.before'](e);await hooks['execute.after'](e);
  assert.equal(e.result.content,status); assert.equal(reasons.at(-1)[0],'protected_tool');
 }
 assert.equal(reasons.length,statusOut+3);
});

const MINUTE=60*1000,HOUR=60*MINUTE,DAY=24*HOUR;
const saver=(directory,options)=>async id=>{
 const reasons=[],result=await createOutputStore(directory,options)({...base,id},0,source,compactToolText(source,'json'),r=>reasons.push(r));
 return result?'published':reasons.at(-1);
};
const recordsOf=async directory=>(await fs.readdir(directory)).filter(x=>/^[a-f0-9]{64}$/.test(x)).sort();
const seedRecord=async(directory,letter,metadata,padding=0)=>{
 const name=letter.repeat(64);await fs.mkdir(path.join(directory,name));
 await fs.writeFile(path.join(directory,name,'original.txt'),'x'.repeat(padding));
 if(metadata!==undefined) await fs.writeFile(path.join(directory,name,'metadata.json'),typeof metadata==='string'?metadata:JSON.stringify(metadata));
 return name;
};
test('only published records count towards the record limit',async t=>{
 const {directory}=await fixture(t),save=saver(directory,{maxRecords:3});
 await fs.mkdir(path.join(directory,'masked'));await fs.mkdir(path.join(directory,'.pending-left'));
 for(const id of ['a','b','c']) assert.equal(await save(id),'published');
 assert.equal(await save('d'),'store_record_limit');
 assert.equal((await recordsOf(directory)).length,3);
 assert.ok((await fs.stat(path.join(directory,'masked'))).isDirectory());
});
test('a full store evicts only as many records past the retention floor as needed, oldest first',async t=>{
 const {directory}=await fixture(t),now=Date.now(),save=saver(directory,{maxRecords:3,now:()=>now,minRetentionMs:7*DAY});
 const older=await seedRecord(directory,'a',{created_ms:now-8*DAY}),oldest=await seedRecord(directory,'b',{created_ms:now-9*DAY}),fresh=await seedRecord(directory,'c',{created_ms:now-6*DAY});
 assert.equal(await save('one'),'published');
 let left=await recordsOf(directory);assert.equal(left.length,3);assert.ok(left.includes(older)&&left.includes(fresh)&&!left.includes(oldest));
 assert.equal(await save('two'),'published');
 left=await recordsOf(directory);assert.equal(left.length,3);assert.ok(left.includes(fresh)&&!left.includes(older));
 assert.equal(await save('three'),'store_record_limit');
 assert.deepEqual(await recordsOf(directory),left);
});
test('records with missing or corrupt metadata are evictable without throwing',async t=>{
 for(const metadata of [undefined,'{"created_ms":','null',{created_ms:'yesterday'}]){
  const {directory}=await fixture(t),fresh=await seedRecord(directory,'a',{created_ms:Date.now()}),broken=await seedRecord(directory,'b',metadata);
  assert.equal(await saver(directory,{maxRecords:2})('new'),'published',String(metadata));
  const left=await recordsOf(directory);assert.equal(left.length,2);assert.ok(left.includes(fresh)&&!left.includes(broken));
 }
});
test('the byte budget evicts old records too, and deletes nothing when that cannot make room',async t=>{
 const {directory}=await fixture(t),now=Date.now(),maxBytes=60_000,save=saver(directory,{maxBytes,now:()=>now});
 const old=await seedRecord(directory,'a',{created_ms:now-8*DAY},50_000),fresh=await seedRecord(directory,'b',{created_ms:now},1000);
 assert.equal(await saver(directory,{maxBytes:2000,now:()=>now})('huge'),'store_byte_limit');
 assert.deepEqual(await recordsOf(directory),[old,fresh]);
 assert.equal(await save('new'),'published');
 const left=await recordsOf(directory);assert.equal(left.length,2);assert.ok(left.includes(fresh)&&!left.includes(old));
 await seedRecord(directory,'c',{created_ms:now},50_000);
 assert.equal(await save('blocked'),'store_byte_limit');
 assert.equal((await recordsOf(directory)).length,3);
});
test('a stale writer lock is recovered; a live or fresh one is not',async t=>{
 const dead=spawnSync(process.execPath,['--eval','']).pid;
 const cases=[['dead PID',String(dead),0,'published'],['live PID',String(process.pid),2*60_000,'store_busy'],['fresh empty lock','',0,'store_busy'],
  ['old empty lock','',2*60_000,'published'],['old garbage lock','not a pid',2*60_000,'published']];
 for(const [name,content,age,expected] of cases){
  const {directory}=await fixture(t),lock=path.join(directory,'.writer.lock');
  await fs.writeFile(lock,content);const at=new Date(Date.now()-age);await fs.utimes(lock,at,at);
  assert.equal(await saver(directory)('x'),expected,name);
  if(expected==='published') await assert.rejects(fs.lstat(lock),{code:'ENOENT'},name);
  else assert.equal(await fs.readFile(lock,'utf8'),content,name);
 }
});
test('a PID that may not be signalled, or a second lock conflict, stays busy',async t=>{
 const {directory}=await fixture(t),lock=path.join(directory,'.writer.lock');await fs.writeFile(lock,'4242');
 const kill=t.mock.method(process,'kill',()=>{throw Object.assign(new Error('denied'),{code:'EPERM'});});
 assert.equal(await saver(directory)('x'),'store_busy');
 kill.mock.mockImplementation(()=>{throw Object.assign(new Error('gone'),{code:'ESRCH'});});
 let opens=0;const io={...fs,open:async(file,...rest)=>{if(file===lock){opens++;throw Object.assign(new Error('exists'),{code:'EEXIST'});}return fs.open(file,...rest);}};
 assert.equal(await saver(directory,{io})('x'),'store_busy');assert.equal(opens,2);
});

// Reuses one store, unlike saver(), so its record cache and callbacks persist across writes.
const reuse=(directory,options)=>{
 const store=createOutputStore(directory,options);
 return async id=>{const reasons=[];return await store({...base,id},0,source,compactToolText(source,'json'),r=>reasons.push(r))?'published':reasons.at(-1);};
};
test('a full store of records older than an hour keeps accepting results; younger ones are never evicted',async t=>{
 const now=Date.now();
 for(const [age,expected] of [[2*HOUR,'published'],[10*MINUTE,'store_record_limit']]){
  const {directory}=await fixture(t),names=[];
  for(const [i,letter] of ['a','b','c','d'].entries()) names.push(await seedRecord(directory,letter,{created_ms:now-age-i*1000}));
  assert.equal(await saver(directory,{maxRecords:4,now:()=>now})('new'),expected);
  const left=await recordsOf(directory);assert.equal(left.length,4);
  assert.deepEqual(names.filter(x=>!left.includes(x)),expected==='published'?[names[3]]:[]);
 }
});
test('eviction order is unverifiable, week-old, then hour-old; one event per tier reports the count',async t=>{
 const {directory}=await fixture(t),now=Date.now(),events=[];
 const young=await seedRecord(directory,'a',{created_ms:now-10*MINUTE}),hours=await seedRecord(directory,'b',{created_ms:now-2*HOUR});
 const week=await seedRecord(directory,'c',{created_ms:now-9*DAY}),corrupt=await seedRecord(directory,'d','{');
 const save=reuse(directory,{maxRecords:4,now:()=>now,onEvicted:e=>events.push(e)});
 for(const [i,gone] of [corrupt,week,hours].entries()){
  const before=await recordsOf(directory);
  assert.equal(await save(`new-${i}`),'published');
  const after=await recordsOf(directory);assert.deepEqual(before.filter(x=>!after.includes(x)),[gone]);
 }
 assert.equal(await save('blocked'),'store_record_limit');assert.ok((await recordsOf(directory)).includes(young));
 assert.deepEqual(events,['unverifiable','expired','capacity'].map(reason=>({sessionID:'session',reason,count:1})));

 const many=(await fixture(t)).directory,batch=[];
 for(const [letter,age] of [['a',2*HOUR],['b',3*HOUR],['c',8*DAY],['d',9*DAY]]) await seedRecord(many,letter,{created_ms:now-age});
 assert.equal(await saver(many,{maxRecords:2,now:()=>now,onEvicted:e=>{batch.push([e.reason,e.count]);throw Error('telemetry unavailable');}})('new'),'published');
 assert.deepEqual(batch,[['expired',2],['capacity',1]]);
 assert.equal((await recordsOf(many)).length,2);
});
test('a record dated slightly ahead is protected; one dated days ahead is evicted first',async t=>{
 const {directory}=await fixture(t),now=Date.now(),save=saver(directory,{maxRecords:3,now:()=>now});
 const step=await seedRecord(directory,'a',{created_ms:now+5*MINUTE}),far=await seedRecord(directory,'b',{created_ms:now+2*DAY}),old=await seedRecord(directory,'c',{created_ms:now-9*DAY});
 assert.equal(await save('one'),'published');
 let left=await recordsOf(directory);assert.ok(!left.includes(far)&&left.includes(old)&&left.includes(step));
 assert.equal(await save('two'),'published');
 assert.equal(await save('three'),'store_record_limit');
 assert.ok((await recordsOf(directory)).includes(step));
});
test('the byte limit evicts only enough hour-old records',async t=>{
 const {directory}=await fixture(t),now=Date.now();
 const newer=await seedRecord(directory,'a',{created_ms:now-2*HOUR},30_000),older=await seedRecord(directory,'b',{created_ms:now-3*HOUR},30_000);
 assert.equal(await saver(directory,{maxBytes:70_000,now:()=>now})('new'),'published');
 const left=await recordsOf(directory);assert.equal(left.length,2);assert.ok(left.includes(newer)&&!left.includes(older));
});
test('a record that cannot be removed neither fails nor blocks the write',async t=>{
 const {directory}=await fixture(t),now=Date.now(),events=[];
 const stuck=await seedRecord(directory,'a',{created_ms:now-3*HOUR}),next=await seedRecord(directory,'b',{created_ms:now-2*HOUR});
 const io={...fs,rm:async(file,...rest)=>{if(file===path.join(directory,stuck))throw Object.assign(new Error('denied'),{code:'EACCES'});return fs.rm(file,...rest);}};
 const save=reuse(directory,{io,maxRecords:2,now:()=>now,onEvicted:e=>events.push([e.reason,e.count])});
 assert.equal(await save('one'),'published');
 let left=await recordsOf(directory);assert.ok(left.includes(stuck)&&!left.includes(next));
 assert.equal(await save('two'),'store_record_limit');
 assert.deepEqual(await recordsOf(directory),left);assert.deepEqual(events,[['capacity',1]]);
});
test('known records are not read again; records added or removed by another process are noticed',async t=>{
 const {directory}=await fixture(t),now=Date.now(),reads=[];
 for(let i=0;i<50;i++){
  const name=i.toString(16).padStart(64,'0');await fs.mkdir(path.join(directory,name));
  await fs.writeFile(path.join(directory,name,'metadata.json'),JSON.stringify({created_ms:now}));
 }
 const counted=method=>async(file,...rest)=>{if(/^0{60}/.test(path.relative(directory,String(file))))reads.push(file);return fs[method](file,...rest);};
 const io={...fs,lstat:counted('lstat'),readFile:counted('readFile'),open:counted('open'),readdir:counted('readdir')};
 const save=reuse(directory,{io,maxRecords:52,now:()=>now});
 assert.equal(await save('one'),'published');assert.equal(reads.length,150);
 reads.length=0;assert.equal(await save('two'),'published');assert.deepEqual(reads,[]);
 await fs.rm(path.join(directory,'0'.repeat(64)),{recursive:true});await seedRecord(directory,'a',{created_ms:now});
 assert.equal(await save('three'),'store_record_limit');
 await fs.rm(path.join(directory,'a'.repeat(64)),{recursive:true});
 assert.equal(await save('three'),'published');
 assert.deepEqual(reads,[]);
});
test('a transient read error protects the record for that write only',async t=>{
 for(const method of ['open','lstat']){
  const {directory}=await fixture(t),now=Date.now(),old=await seedRecord(directory,'a',{created_ms:now-9*DAY});
  let failing=true;
  const io={...fs,[method]:async(file,...rest)=>{if(failing&&String(file).startsWith(path.join(directory,old)))throw Object.assign(new Error('too many open files'),{code:'EMFILE'});return fs[method](file,...rest);}};
  const save=reuse(directory,{io,maxRecords:1,now:()=>now});
  assert.equal(await save('one'),'store_record_limit',method);assert.deepEqual(await recordsOf(directory),[old]);
  failing=false;
  assert.equal(await save('one'),'published',method);assert.ok(!(await recordsOf(directory)).includes(old));
 }
});
test('abandoned .pending directories are removed, at most 8 per write, without failing it',async t=>{
 const {directory}=await fixture(t),now=Date.now(),at=new Date(now-2*HOUR);
 const make=async(name,old)=>{const dir=path.join(directory,name);await fs.mkdir(dir);await fs.writeFile(path.join(dir,'original.txt'),'x');if(old)await fs.utimes(dir,at,at);};
 await make('masked',true);await make('.pending-fresh',false);for(let i=0;i<10;i++)await make(`.pending-${i}`,true);
 const pending=async()=>(await fs.readdir(directory)).filter(x=>x.startsWith('.pending-'));
 const broken={...fs,rm:async()=>{throw Object.assign(new Error('denied'),{code:'EACCES'});}};
 assert.equal(await saver(directory,{io:broken,now:()=>now})('zero'),'published');assert.equal((await pending()).length,11);
 assert.equal(await saver(directory,{now:()=>now})('one'),'published');assert.equal((await pending()).length,3);
 assert.equal(await saver(directory,{now:()=>now})('two'),'published');assert.deepEqual(await pending(),['.pending-fresh']);
 assert.ok((await fs.stat(path.join(directory,'masked'))).isDirectory());
});
test('the installed store reports evictions at the default 1024-record limit',async t=>{
 const {directory}=await fixture(t),hooks={},events=[],created_ms=Date.now()-2*HOUR;
 for(let i=0;i<1024;i++){
  const name=i.toString(16).padStart(64,'0');await fs.mkdir(path.join(directory,name));
  await fs.writeFile(path.join(directory,name,'metadata.json'),JSON.stringify({created_ms:created_ms+i}));
 }
 await installContextCompression({tool:{hook:async(n,fn)=>{hooks[n]=fn;}}},{snapshotDirectory:directory,diagnostics:{record:e=>events.push(e)}});
 const e={...base,status:'completed',result:{content:source}};await hooks['execute.before'](e);await hooks['execute.after'](e);
 assert.deepEqual(events[0],{type:'store_eviction',sessionID:'session',reason:'capacity',count:1});assert.equal(events[1].reason,'prepared');
 const left=await recordsOf(directory);assert.equal(left.length,1024);assert.ok(!left.includes('0'.repeat(64)));
});
test('masked and failed original reads are observed without paths; lookalike paths are not',async t=>{
 const {directory}=await fixture(t),hooks={},events=[],hex='a'.repeat(64);
 await installContextCompression({tool:{hook:async(n,fn)=>{hooks[n]=fn;}}},{snapshotDirectory:directory,diagnostics:{record:e=>events.push(e)}});
 const read=async(file,status)=>{
  events.length=0;const e={...base,id:'read',tool:'read',input:{path:file},status,result:{content:'text'}};
  await hooks['execute.before'](e);await hooks['execute.after'](e);
  assert.ok(!JSON.stringify(events).includes(hex));
  return events.filter(x=>x.type!=='candidate');
 };
 const masked=path.join(directory,'masked',hex,'chunks.jsonl'),compressed=path.join(directory,hex,'original.txt');
 assert.deepEqual(await read(masked,'completed'),[{type:'native_original_retrieval',sessionID:'session',reason:'masked'}]);
 assert.deepEqual(await read(compressed,'completed'),[{type:'native_original_retrieval',sessionID:'session'}]);
 for(const file of [masked,compressed]) assert.deepEqual(await read(file,'error'),[{type:'original_read_failed',sessionID:'session'}]);
 for(const file of [path.join(directory,'masked','masked',hex,'chunks.jsonl'),path.join(directory,'other',hex,'chunks.jsonl'),path.join(`${directory}-copy`,'masked',hex,'chunks.jsonl'),
  path.join(directory,'masked','abc','chunks.jsonl'),path.join(directory,'masked',hex,'metadata.json'),undefined])
  for(const status of ['completed','error']) assert.deepEqual(await read(file,status),[],String(file));
});
