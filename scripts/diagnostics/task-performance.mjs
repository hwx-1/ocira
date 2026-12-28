// Offline coordinator benchmark. Run at the repository root using Node 24.x after installing deps.
// No real DB, model, plugins, shell tools, personal data, or app settings.
// --outcomes adds a clarification and an interrupted stream after a simulated write.
// --eval adds verified recovery and exhaustion; emit one portable, redacted report.
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { fixtureReport } from './execution-eval.mjs';

const { values: flags } = parseArgs({options: {
  outcomes: {type:'boolean'}, snapshots: {type:'boolean'}, eval: {type:'boolean'},
  repeat: {type:'string',default:'1'}
}});
assert.ok(/^(?:[1-9]|10)$/.test(flags.repeat) && (flags.eval || flags.repeat==='1'), '--repeat 1..10 requires --eval');
assert.ok(!(flags.eval && flags.snapshots), '--snapshots outputs JSONL and cannot be mixed with --eval');
const samples=[];

const dir=pathToFileURL(resolve('packages/agent-daemon/src')+'/').href;
const sdk=pathToFileURL(resolve('packages/protocol-sdk/src')+'/').href;
const mocks=new Map(Object.entries({
  'config.ts':'export const daemonConfig={ taskNodeMaxSteps:24,homeDir:"." };',
  'db/sqlite.ts':'export const daemonDb={getTask:()=>({}),getTaskRound:()=>({rawPrompt:globalThis.__benchPrompt}),upsertDagNode:()=>{},recordToolCall:()=>{}};',
  'experts/loader.ts':'export const expertRegistry={ listAutoRoutableExperts:()=>[] }; export const rankExperts=()=>[], resolveExpertCandidate=()=>{}, hasCapability=()=>true;',
  'model-pool/gateway.ts':'export const modelPool=globalThis.__benchModel;',
  'system/settings.ts':'export const engineSettings={get:()=>({execution:{maxNodesPerTask:4}})};',
  'system/thread-memory.ts':'export const canReadTaskMemory=()=>false, captureTaskRead=()=>()=>false;',
  'system/history-sync.ts':'export const historySync={};',
  'system/directives.ts':'export const buildDirectives=()=>"";',
  'system/bot-store.ts':`
    function unexpectedBotAccess() { throw new Error("The benchmark has no Bot or group"); }
    export { unexpectedBotAccess as loadBotPrompt, unexpectedBotAccess as loadGroupBotRole, unexpectedBotAccess as describeProjectWorkspace };
  `,
  'plugin-runtime/manager.ts':'export const pluginRuntime={skillPrompt:()=>""};',
  'plugin-runtime/task-tools.ts':'export const resolveTaskTools=()=>({tools:{},toolNames:[]});',
}).map(([p,s])=>[dir+p,s]));
registerHooks({
  resolve(specifier, context, next) {
    const parent=context.parentURL??'';
    if(specifier==='@myagent/protocol-sdk') return {url:sdk+'index.ts',shortCircuit:true};
    if((parent.startsWith(dir)||parent.startsWith(sdk)) && specifier.startsWith('.') && specifier.endsWith('.js'))
      return {url:new URL(specifier.replace(/\.js$/,'.ts'),parent).href,shortCircuit:true};
    return next(specifier,context);
  },
  load(url,context,next){
    if(mocks.has(url)) return {shortCircuit:true,format:'module',source:mocks.get(url)};
    if(url.endsWith('.ts')&&(url.startsWith(dir)||url.startsWith(sdk)))
      return {shortCircuit:true,format:'module',source:stripTypeScriptTypes(readFileSync(fileURLToPath(url),'utf8'),{mode:'transform'})};
    return next(url,context);
  },
});
globalThis.__benchModel={};
const {MultiExpertDagOrchestrator}=await import(dir+'orchestrator/dag-engine.ts');
const {prepareTaskExecution}=await import(dir+'system/execution-preparation.ts');
const {analyzeImages}=await import(dir+'model-pool/vision.ts');
const {snapshotWorkspace}=await import(dir+'orchestrator/workspace-evidence.ts');

const tmp=mkdtempSync(join(tmpdir(),'ocira-bench-'));
try {
const img=join(tmp,'pic.png');
writeFileSync(img,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+MILzWQAAAABJRU5ErkJggg==','base64'));
const root=join(tmp,'workspace');
mkdirSync(root);execFileSync('git',['init','-q',root]);
const payload=Buffer.alloc(4096,'x');
function populate(start,end){
  for(let i=start;i<end;i++) {
    const sub=join(root,String(i%10));
    if(i<10)mkdirSync(sub);
    writeFileSync(join(sub,i+'.ts'),payload);
  }
}
const plannerDelay=120, visionDelay=120, executorDelay=120;
const step=(id,dependsOn=[])=>({id,title:'node_'+id,instruction:'read fixture',expertId:'general-assistant',dependsOn,isVerificationStep:false});
async function run(caseId,{single=false,picture=false,edit=false,dag=false,tools=0,short=false,waiting=false,interrupted=false,recovery=false,exhausted=false}) {
  if(single) process.env.MYAGENT_ORCHESTRATOR_MODE='single';
  else if(dag) process.env.MYAGENT_ORCHESTRATOR_MODE='dag';
  else delete process.env.MYAGENT_ORCHESTRATOR_MODE;
  const track={};
  const outcomes=[], completedTools=[], deliveries=[];
  let calls=0, count=0, writes=0;
  const target=join(root,'0','0.ts');
  // Same project contents at the start of each case and each repetition.
  writeFileSync(target,payload);
  const t0=performance.now();
  const mark=label=>{track[label]??=Math.round(performance.now()-t0)};
  globalThis.__benchModel.generateStructuredWithFallback=async()=>{
    calls++;mark('planner_start');await pause(plannerDelay);mark('planner_end');
    return {object:{goalSummary:'Read',nodes:dag?[step('A'),step('B'),step('C',['A'])]:[step('A')]}};
  };
  globalThis.__benchModel.streamWithFallback=({expertId,messages,tools:available,onRoute})=>{
    onRoute?.({endpointId:'fixture',logicalModelId:'fixture',toolEventsObservable:true});
    assert.ok(!available?.plan_update); // UI-only progress is event driven.
    const vision=expertId==='vision-analyzer';
    const id=vision?'vision':(messages[0].content.match(/node_([ABC])/u)?.[1]??'A');
    const index=++count;
    calls++;mark(id+'_start');
    if(!vision)mark('executor_start');
    return {fullStream:(async function* () {
      await pause(vision?visionDelay:dag?({A:60,B:300,C:160})[id]:executorDelay);
      mark(id+'_delta');
      if((edit||interrupted)&&!vision&&(!recovery||(!exhausted&&index===2))) {
        if(recovery)assert.ok(track.retry_start!==undefined);
        const action={toolCallId:'write_'+index,toolName:'fs_writeFile'};
        if(interrupted||recovery) yield {type:'tool-call',...action,args:{filePath:'0/0.ts'}};
        writes++;
        writeFileSync(target,Buffer.alloc(4096,interrupted?'w':'v'));
        if(recovery) {
          yield {type:'tool-result',...action,result:{status:'applied'}};
          yield {type:'step-finish'};
        }
        if(interrupted) {
          yield {type:'tool-result',...action,result:'fixture'};
          yield {type:'text-delta',textDelta:'partial output'};
          return; // A tool result followed by EOF must not be replayed or counted as delivery.
        }
      }
      if(index<=tools){
        const action={toolCallId:'call_'+index,toolName:'fs_readFile'};
        yield {type:'tool-call',...action,args:{filePath:'0/0.ts'}};
        yield {type:'tool-result',...action,result:'fixture'};
        yield {type:'step-finish'};yield {type:'finish',finishReason:'tool-calls'};return;
      }
      const text=waiting?'Which component should I review?':short?'首先，建议使用紧凑视图。若要撤销，请用快捷键 Esc。':'sample result';
      yield {type:'text-delta',textDelta:text};
      if(!dag&&!vision&&!tools)await pause(80);
      yield {type:'finish',finishReason:'stop'};mark(id+'_end');
    })()};
  };
  const ctrl=new AbortController();
  const prompt=edit?'修复项目代码':dag?'并行分析三组依赖':'解释项目的组件结构';
  globalThis.__benchPrompt=prompt;
  const prepared=await prepareTaskExecution({prompt,defer:false,executionRoot:root,
    prepareEnvironment:()=>{},syncPlugins:async()=>{},analyzeImages:async()=>picture?
      analyzeImages([{filePath:img,name:'pic.png',mimeType:'image/png'}],prompt,ctrl.signal):''});
  mark('prepared');
  const runner=new MultiExpertDagOrchestrator({
    broadcast:event=>{
      if(event.chunkKind==='text')mark('first_text_event');
      if(event.nodeId==='delivery_retry'&&event.status==='running')mark('retry_start');
      if(event.nodeId==='orchestrator-error'&&event.status==='failed')mark('orchestrator_error');
      if(event.toolStatus==='completed')completedTools.push(event.toolCallId);
    },
    getAllSystemTools:()=>({}),getTurnIntent:()=>waiting?'clarify':edit?'edit':'default',
    onTurnCompleted:turn=>{
      outcomes.push(turn.status);
      if (exhausted) assert.match(turn.assistantOutput, /未检测到本轮工作区的文件改动/);
      if(turn.status==='completed') {
        mark('delivery');
        deliveries.push(turn.assistantOutput);
      }
    },
  });
  const execute=()=>runner.executeTask('fixture',prepared.prompt,root,undefined,undefined,ctrl.signal);
  if(exhausted) await assert.rejects(execute,/未检测到本轮工作区的文件改动/);
  else if(interrupted) await assert.rejects(execute);
  else await execute();
  mark('done');
  assert.equal(calls,(dag&&!single?1:0)+(picture?1:0)+(dag?3:1)+tools+Number(recovery));
  if(dag) assert.ok(track.C_start>=track.A_end && track.C_start<track.B_end);
  if(short) assert.equal(calls,1);
  assert.equal(track.retry_start!==undefined,recovery);
  // Settlement reports a single failed turn before rejecting verification.
  if(exhausted)assert.ok(track.orchestrator_error!==undefined);
  assert.deepEqual(outcomes,[exhausted||interrupted?'failed':waiting?'waiting_input':'completed']);
  assert.deepEqual(completedTools,interrupted?['write_1']:recovery&&!exhausted?['write_2']:Array.from({length:tools},(_,i)=>'call_'+(i+1)));
  assert.equal(writes,(edit&&!exhausted)||interrupted?1:0);
  assert.ok(readFileSync(target).equals(writes?Buffer.alloc(4096,interrupted?'w':'v'):payload),caseId);
  // Check callback content in addition to the terminal status, exact write count, bytes and tool ledger.
  const delivered=outcomes[0]==='completed';
  assert.equal(deliveries.length,Number(delivered));
  if(delivered) assert.ok(deliveries[0].includes(short?'使用紧凑视图':'sample result'),caseId);
  if(flags.eval) {
    const planMs=(track.planner_end??0)-(track.planner_start??0);
    samples.push({caseId,outcome:outcomes[0]??'failed',
      issuePhase:interrupted?'stream':recovery?'delivery':null,
      recoveryAttempts:Number(track.retry_start!==undefined),
      calls,completedTools:completedTools.length,writes,
      totalMs:track.done,firstTextMs:track.first_text_event??null,
      stagesMs:{prepare:track.prepared,plan:planMs,beforeExecution:track.executor_start-track.prepared-planMs,
        executionAndVerification:track.done-track.executor_start},
      // One fixed operation key per scenario. A delivery retry is not an interrupted-session recovery.
      quality:{verification:delivered?'passed':'unknown',duplicateActions:Math.max(0,writes-1),
        recovery:interrupted?'must_check':'none',deliveryMs:track.delivery??null,
        failureKind:interrupted?'transport':exhausted?'verification':'unknown'},
      usage:null});
    return;
  }
  console.log(JSON.stringify({single,picture,edit,dag,tools,short,waiting,interrupted,calls,ms:track,
    outcome:outcomes[0],completedTools:completedTools.length,writes}));
}
populate(0,1000);
const cases={single:{single:true},direct:{},short:{short:true},vision:{picture:true},tools:{tools:3},dag:{dag:true},edit:{edit:true}};
if(flags.outcomes||flags.eval)Object.assign(cases,{clarify:{waiting:true},interrupted:{interrupted:true}});
if(flags.eval)Object.assign(cases,{recovered:{edit:true,recovery:true},exhausted:{edit:true,recovery:true,exhausted:true}});
for(let i=0;i<Number(flags.repeat);i++) {
  for(const [caseId,options] of Object.entries(cases))await run(caseId,options);
}
if(flags.eval)console.log(JSON.stringify(fixtureReport(samples,readFileSync(fileURLToPath(import.meta.url),'utf8'))));
if(flags.snapshots){
let n=1000;
for (const size of [1000,5000,10000]){
  populate(n,size);n=size;
  const elapsed=[];
  for(let i=0;i<5;i++){
    const t0=performance.now();
    const snap=await snapshotWorkspace([root]);
    assert.ok(snap.ok);assert.equal(snap.fileCount,size);
    elapsed.push(Math.round(performance.now()-t0));
  }
  console.log(JSON.stringify({size,bytesPerFile:4096,ms:elapsed,median:[...elapsed].sort((a,b)=>a-b)[2]}));
}
}
} finally {rmSync(tmp,{recursive:true,force:true})}
