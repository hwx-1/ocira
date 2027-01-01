import { GIT_APPROVAL_TTL_MS, type GitCommitExecuteParams, type GitTargetExecuteParams, type GitOperationTargetReceipt, type GitPlanIntent, type GitOperationReceipt } from '@myagent/protocol-sdk';
import { authorize, bindCheckout, check, digest, scan, type Checkout, type Scope } from './collab-scan.js';
import { makePlan, fingerprint, remoteHead, remoteIdentity, type Plan, type Target } from './collab-plan.js';
import { commit, merge, push, configuredGate, type Gate } from './collab-execute.js';
import { withGitLocks, repoLockKey, worktreeLockKey } from './lock.js';
import { beginExecution, buildReceipt, finalizeOperation, assertReconcilable, recordTargetResult, type OperationJournal } from './operation-journal.js';
import { GitCollabError } from './errors.js';
import { identifyRepository } from './repository.js';

export type Execute = GitCommitExecuteParams | GitTargetExecuteParams;
export interface Principal {remote:boolean; local:boolean; pairing?:string; nlq?:{identity:string; conversation:string; chatSessionId?:string; current:()=>boolean; checkout?:Checkout}}
export interface Approval {status:string;action_type:string;task_id:string;resolved_at:number;resolved_by:string;payload:string}
interface Dependencies {
 journal:OperationJournal;
 scope:(actor:Principal,write:boolean)=>Scope;
 approval:(id:string)=>Approval|undefined;
 gate?:Gate;
 onExecuted?:(cwd:string,repoId:string,receipt:GitOperationReceipt)=>void;
 expireApproval?:(id:string,reason:'turn-rewritten'|'plan-expired')=>void;
 requestApproval?:(taskId:string|undefined,plan:Plan,targets:unknown,planFingerprint:string,actor:Principal)=>string | void;
}
interface Cached {cwd:string;intent:GitPlanIntent;plan:Plan;owner:string}
const owner=(p:Principal)=>digest([p.remote,p.local,p.pairing,...(p.nlq?[p.nlq.identity,p.nlq.conversation]:[]),...(p.nlq?.checkout?[p.nlq.checkout]:[])]);
const location=(t:Target)=>'worktreePath' in t?t.worktreePath:'targetWorktreePath' in t?t.targetWorktreePath:null;
export function approvalCheck(row:Approval|undefined,p:Execute,plan:Plan,targets:unknown,identity?:string){
 check(row,'APPROVAL_REQUIRED');
 check(row.status!=='expired' && row.resolved_by!=='daemon-restart','APPROVAL_EXPIRED');
 check(row.status==='approved' && row.resolved_at && (identity ? row.resolved_by===`client:${identity}` : ['client','user'].includes(row.resolved_by)),'APPROVAL_REQUIRED');
 check(row.resolved_at>=plan.createdAt && row.resolved_at<=Date.now() && row.resolved_at+GIT_APPROVAL_TTL_MS>Date.now(),'APPROVAL_EXPIRED');
 const a=JSON.parse(row.payload);
 if(identity)check(a.identity===identity && p.origin==='nlq','APPROVAL_SCOPE_MISMATCH');
 check(row.action_type===`git.${plan.action}` && row.task_id===(p.taskId??`git:${plan.repo.repoId}`) && a.planId===plan.planId && a.planFingerprint===p.planFingerprint && a.repoId===plan.repo.repoId && a.action===plan.action && a.expiresAt===plan.expiresAt && digest(a.targets)===digest(targets),'APPROVAL_SCOPE_MISMATCH');
}
export function selection(plan:Plan,p:Execute){
 check(('targets' in p)===(plan.action==='commit'),'INVALID_PARAMS');
 if('targets' in p){
   check(p.message===undefined || p.message===plan.message,'PLAN_STALE');
 }
 const rows='targets' in p?p.targets:[{targetKey:p.targetKey,paths:undefined}];
 check(new Set(rows.map(r=>r.targetKey)).size===rows.length,'INVALID_PARAMS');
 return rows.map(r=>{
   const t=plan.targets.find(t=>t.targetKey===r.targetKey);
   check(t,'PATH_NOT_IN_PLAN');
   if(t.blockReason)throw new GitCollabError(t.blockReason.code,t.blockReason.message);
   if(t.requiresSecondConfirm)check(t.secondConfirmToken && t.secondConfirmToken===p.confirmToken,'SECOND_CONFIRM_REQUIRED');
   if(!('files' in t))return {t,paths:undefined};
   const message=t.message ?? plan.message;
   check(message?.trim() && !message.includes('\0'),'COMMIT_MESSAGE_EMPTY');
   const allowed=new Set(t.files.filter(f=>f.selected).map(f=>f.path));
   const paths=r.paths??t.files.filter(f=>f.selected && f.group!=='untracked').map(f=>f.path);
   check(paths.length,'NOTHING_TO_COMMIT');
   check(paths.every(path=>allowed.has(path)) && paths.length===new Set(paths).size,'PATH_NOT_IN_PLAN');
   return {t,paths:[...paths].sort()};
 });
}
export class CollabService {
 private plans=new Map<string,Cached>();
 constructor(private deps:Dependencies){}
 expireRequest(request:Execute,reason:'turn-rewritten'|'plan-expired'){
   this.plans.delete(request.planId);
   if(request.approvalId)this.deps.expireApproval?.(request.approvalId,reason);
 }
 private finish(id:string,cwd:string,repoId:string) {
   const journal=this.deps.journal;
   const receipt=buildReceipt(journal,finalizeOperation(journal,id));
   // The journal is authoritative even when a desktop listener disconnects.
   try { this.deps.onExecuted?.(cwd,repoId,receipt); }
   catch { console.warn('[Git] 无法广播已记录的操作结果',id); }
   return receipt;
 }
 private scope(user:Principal,write:boolean):Scope {
   return {...this.deps.scope(user,write),checkout:user.nlq?.checkout};
 }
 bind(cwd:string,user:Principal,task?:{id:string;branch:string}){
   check(user.local && !user.remote && user.nlq?.current(),'UNSUPPORTED_BY_SOURCE');
   return bindCheckout(cwd,this.scope(user,false),task);
 }
 status(cwd:string,user:Principal){return scan(cwd,this.scope(user,false));}
 plan(cwd:string,intent:GitPlanIntent,user:Principal){
   const plan=makePlan(cwd,intent,this.scope(user,false));
   for(const [id,c] of this.plans)if(c.plan.expiresAt<=Date.now())this.plans.delete(id);
   if(this.plans.size>=256)this.plans.delete(this.plans.keys().next().value!);
   this.plans.set(plan.planId,{cwd,intent:structuredClone(intent),plan,owner:owner(user)});
   return structuredClone(plan);
 }
 private audit(id:string,user:Principal){
   const r=this.deps.journal.findById(id);check(r,'OPERATION_NOT_FOUND');
   const request=JSON.parse(r.requestJson);
   check(user.local&&!user.remote || request.owner===owner(user),'PROJECT_OUT_OF_SCOPE');
   const scope=this.deps.scope(user,false);
   authorize(request.cwd,scope);
   const repo=identifyRepository(request.cwd,scope); authorize(repo.commonDir,scope);
   check(repo.repoId===r.repoId,'PROJECT_OUT_OF_SCOPE');
   for(const t of this.deps.journal.listTargets(id))if(t.worktreePath)check(scope.permits?.(t.worktreePath)!==false,'PROJECT_OUT_OF_SCOPE');
   return {r,request};
 }
 operation(id:string,user:Principal){
   const {r,request}=this.audit(id,user);
   const {action,state,planFingerprint,createdAt,updatedAt,finishedAt}=r;
   return {operation:{id,action,state,planFingerprint,request,createdAt,updatedAt,finishedAt},targets:buildReceipt(this.deps.journal,r).targets};
 }
 async reconcile(id:string,expected:string|undefined,user:Principal){
   const j=this.deps.journal;
   const {r}=this.audit(id,user);
   return withGitLocks([repoLockKey(r.repoId)],()=>{
     const {request:q}=this.audit(id,user);
     const record=assertReconcilable(j,id,expected);
     check(record.action==='push','OPERATION_STATE_INVALID');
     const t=j.listTargets(id)[0];
     check(remoteIdentity(q.cwd,q.remote)===q.address,'PLAN_STALE');
     try {if(remoteHead(q.cwd,q.remote,q.branch)!==q.sha)return buildReceipt(j,record);}
     catch{return buildReceipt(j,record);}
     recordTargetResult(j,id,{targetKey:t.targetKey,branch:q.branch,beforeSha:t.beforeSha,afterSha:q.sha,status:'done',resultJson:JSON.stringify({pushedCommits:q.count})});
     return this.finish(id,q.cwd,r.repoId);
   });
 }
 async execute(action:string,p:Execute,user:Principal):Promise<GitOperationReceipt>{
   const j=this.deps.journal,old=j.findByPlanId(p.planId);
   const replay=(id:string)=>{
     const {r,request}=this.audit(id,user);
     check(r.action===action && r.planFingerprint===p.planFingerprint && request.selection===digest(p),'PLAN_STALE');
     return buildReceipt(j,r,true);
   };
   if(old)return replay(old.id);
   const cached=this.plans.get(p.planId);check(cached,'PLAN_EXPIRED');
   const {cwd,intent,plan}=cached;
   check(cached.owner===owner(user),'APPROVAL_SCOPE_MISMATCH');
   check(plan.action===action && fingerprint(plan.targets)===p.planFingerprint,'PLAN_STALE');
   const selected=selection(plan,p);
   const targets=selected.map(({t,paths})=>({targetKey:t.targetKey,paths}));
   const verify=(afterSnapshot=false)=>{
     if(user.nlq)check(user.nlq.current() && p.origin==='nlq','APPROVAL_SCOPE_MISMATCH');
     const scope=this.scope(user,true);
     check(Date.now()<plan.expiresAt,'PLAN_EXPIRED');
     const approval=user.remote||!user.local||p.origin!=='desktop'||p.botId||p.taskId||action==='push'||plan.requiresSecondConfirm;
     if(approval||p.approvalId){
       if(!p.approvalId && !afterSnapshot)return scope;
       if(!p.approvalId) {
         const ticket = this.deps.requestApproval?.(p.taskId,plan,targets,p.planFingerprint,user);
         const approvalId = ticket && user.local && !user.remote && (user.nlq || p.origin==='desktop' && !p.taskId && !p.botId) ? ticket : undefined;
         throw new GitCollabError('APPROVAL_REQUIRED','请在本机确认后继续',{approvalId});
       }
       approvalCheck(this.deps.approval(p.approvalId),p,plan,targets,user.nlq?.identity);
     }
     return scope;
   };
   const recheck=(subset=selected)=>{
     const now=makePlan(cwd,intent,verify(),plan.createdAt);
     check(now.repo.repoId===plan.repo.repoId && subset.every(({t})=>now.targets.some(n=>n.targetKey===t.targetKey && n.fingerprint===t.fingerprint)),'PLAN_STALE');
     verify(true);
   };
   const keys=[repoLockKey(plan.repo.repoId),...selected.flatMap(({t})=>location(t)?[worktreeLockKey(location(t)!)]:[])];
   return withGitLocks(keys,async()=>{
     const existing=j.findByPlanId(plan.planId);if(existing)return replay(existing.id);
     recheck();
     const first=selected[0].t;
     const remote='remote' in first?{remote:first.remote,address:remoteIdentity(cwd,first.remote),branch:first.remoteBranch,sha:first.localSha,count:first.commits.length}:undefined;
     const requestJson=JSON.stringify({cwd,approvalId:p.approvalId,origin:user.remote?'remote':p.origin,sourceSha:'sourceSha' in first?first.sourceSha:undefined,owner:owner(user),selection:digest(p),targets,message:plan.message,messages:selected.flatMap(({t})=>'files' in t && t.message?[{targetKey:t.targetKey,message:t.message}]:[]),sourceBranch:intent.sourceBranch,targetBranch:intent.targetBranch,...remote});
     const begin=beginExecution(j,{planId:p.planId,repoId:plan.repo.repoId,action:plan.action,planFingerprint:p.planFingerprint,requestJson,approvalId:p.approvalId,taskId:p.taskId,origin:user.remote?'remote':p.origin,expiresAt:plan.expiresAt});
     if(begin.replayed)return begin.receipt;
     const id=begin.operationId;
     for(const {t} of selected)recordTargetResult(j,id,{targetKey:t.targetKey,status:'not_run'});
     for(const [idx,item] of selected.entries()){
       const {t,paths}=item;
       const out:GitOperationTargetReceipt={targetKey:t.targetKey,status:'done',retryable:false,worktreePath:location(t)??undefined,branch:'branch' in t?t.branch:'remote' in t?t.localBranch:t.targetBranch,beforeSha:'headSha' in t?t.headSha:'remote' in t?t.beforeRemoteSha??undefined:t.targetSha,via:'strategy' in t&&t.strategy==='temp-integration-branch'?'temp_integration':'manual'};
       try {
         if(idx)recheck([item]);
         if('files' in t)commit(t,paths!,t.message ?? plan.message!,out);
         else if('remote' in t)push(cwd,t,remote!.address,out);
         else await merge(cwd,plan.repo.commonDir,id,t,out,this.deps.gate??configuredGate,recheck);
       } catch(e){
         const error=e instanceof GitCollabError?e:new GitCollabError('INTERNAL','执行失败，请核验仓库');
         out.error=error.toOperationError();out.retryable=error.retryable;
         out.status=error.code==='PUSH_UNCERTAIN'?'uncertain':'failed';
       }
       recordTargetResult(j,id,{...out,errorCode:out.error?.code,errorMessage:out.error?.message,resultJson:JSON.stringify(out)});
     }
     return this.finish(id,cwd,plan.repo.repoId);
   });
 }
}
