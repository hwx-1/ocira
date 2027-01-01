import { randomUUID } from 'node:crypto';
import * as sdk from '@myagent/protocol-sdk';
import { daemonDb } from '../../db/sqlite.js';
import { CollabService,type Approval,type Principal } from '../../git/collab-service.js';
import { check, digest } from '../../git/collab-scan.js';
import { SqliteJournal } from '../../git/sqlite-journal.js';
import { GitCollabError } from '../../git/errors.js';
import { engineSettings } from '../../system/settings.js';
import { RemotePolicy } from '../../system/remote-policy.js';
import type { RpcHandler, RpcContext } from './context.js';
import type { DaemonEvents } from '../runtime/daemon-events.js';
import type { TaskBranchRow } from '../../git/task-branch-map.js';
import { admissions } from '../../db/offline-inbox.js';

export class GitCollabRpc {
 readonly routes:Record<string,RpcHandler>={};
 readonly service:CollabService;
 constructor(private events:DaemonEvents){
   this.service=new CollabService({
     journal:new SqliteJournal(daemonDb.db),
     onExecuted:(cwd,repoId,result)=>{
       // Both desktop commands and NLQ finish here. Replays never publish a second change.
       this.events.broadcast({type:'git.operation',operationId:result.operationId,repoId,action:result.action,state:result.state,at:Date.now()});
       this.events.broadcast({type:'collab.changed',cwd,repoId,operationId:result.operationId,reason:'operation',at:Date.now()});
       for(const t of result.targets)if(t.status==='done')this.events.broadcast({type:'git.changed',cwd:t.worktreePath??cwd,kind:result.action});
     },
     scope:(actor,write)=>{
       const settings=engineSettings.get();
       const policy=new RemotePolicy(settings.remote,actor.pairing);
       if(actor.remote)check(settings.remote.enabled && (!write || settings.remote.allowDispatch && settings.remote.allowGitWrite),'REMOTE_WRITE_DISABLED');
       return {...settings.git,registeredProjects:daemonDb.listProjects().map(p=>p.path),permits:path=>!actor.remote||!policy.workspaceDenial(path),tasks:daemonDb.db.prepare(`SELECT id,title,status,worktree_state worktreeState,worktree_path worktreePath,branch_name branchName,base_ref baseRef FROM tasks WHERE worktree_path IS NOT NULL ORDER BY created_at ASC`).all() as TaskBranchRow[]};
     },
     approval:id=>daemonDb.db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as Approval|undefined,
     expireApproval:(approvalId,reason)=>{
       const expired=daemonDb.db.prepare(`UPDATE approvals SET status='expired',resolved_by=?,resolved_at=?
         WHERE id=? AND status='pending' AND action_type LIKE 'git.%'
         RETURNING task_id AS taskId,action_type AS actionType`).get(reason,Date.now(),approvalId) as
         {taskId:string;actionType:string}|undefined;
       if(expired)this.events.broadcast({type:'approval.expired',approvalId,reason,...expired});
     },
     requestApproval:(taskId,plan,targets,planFingerprint,actor)=>{
       const approvalId=`git_${randomUUID()}`;
       const details=plan.targets.map(({secondConfirmToken,...target})=>target);
       const payload={identity:actor.nlq?.identity,conversation:actor.nlq?.conversation,chatSessionId:actor.nlq?.chatSessionId,
         taskId,effects:plan.effects,excludes:plan.excludes,planId:plan.planId,planFingerprint,action:plan.action,
         repoId:plan.repo.repoId,targets,expiresAt:plan.expiresAt,details,message:plan.message};
       const key=digest(payload);
       const pending=daemonDb.db.prepare(`SELECT id FROM approvals WHERE action_type=? AND status='pending' AND json_extract(payload,'$.key')=?`).get(`git.${plan.action}`,key) as {id:string}|undefined;
       if(pending)return pending.id;
       const request={taskId:taskId??`git:${plan.repo.repoId}`,actionType:`git.${plan.action}`,summary:`${plan.repo.name} · ${plan.action} · 请核对目标与快照`,payload:{...payload,key}};
       daemonDb.createApproval({id:approvalId,...request});
       this.events.emit({...request,desktopOnly:true,type:'approval.required',approvalId,riskLevel:'high'});
       return approvalId;
     }
   });
   for(const name of sdk.GIT_COLLAB_METHOD_NAMES)this.routes[name]=async ctx=>{
     try {
       check(!admissions.has(ctx.ws) && (ctx.localClient||ctx.remote),'UNSUPPORTED_BY_SOURCE');
       const result=await this.handle(name,ctx);
       ctx.reply(sdk.GIT_COLLAB_READ_METHODS.some(m=>m===name) && name!=='collab.operation'?{ok:true,result}:result);
     }catch(e){
       const error=e instanceof GitCollabError?e:new GitCollabError(e instanceof Error && e.name==='ZodError'?'INVALID_PARAMS':'INTERNAL','请求无效或操作失败');
       ctx.reply({ok:false,error:error.toOperationError()});
     }
   };
 }
 private async handle(method:string,ctx:RpcContext){
   const p=ctx.params, service=this.service;
   const user:Principal={local:ctx.localClient,remote:ctx.remote,pairing:ctx.pairingId};
   switch(method){
     case 'collab.status':{
       const q=sdk.CollabStatusParamsSchema.strict().parse(p), s=service.status(q.cwd,user);
       return q.includeBranches===false?{...s,branches:[]}:s;
     }
     case 'collab.worktrees':{
       const {repo,worktrees,checkedAt,truncated}=service.status(sdk.CollabWorktreesParamsSchema.strict().parse(p).cwd,user);return {repo,worktrees,checkedAt,truncated};
     }
     case 'collab.branches':{
       const {repo,branches,checkedAt}=service.status(sdk.CollabBranchesParamsSchema.strict().parse(p).cwd,user);return {repoId:repo.repoId,branches,checkedAt};
     }
     case 'collab.plan':{
       const q=sdk.CollabPlanParamsSchema.strict().parse(p),cwd=q.cwd??q.projectPath;
       check(cwd && (!q.projectPath||q.projectPath===cwd),'INVALID_PARAMS','请明确选择一个登记项目');
       const intent=sdk.GitPlanIntentSchema.strict().parse(p.intent);
       if(intent.targets)for(const target of (p.intent as {targets:unknown[]}).targets){
         check(target && typeof target==='object' && Object.keys(target).every(k=>k==='branch'||k==='worktreePath'||k==='message'),'INVALID_PARAMS');
       }
       return intent.action==='status'?service.status(cwd,user):service.plan(cwd,intent,user);
     }
     case 'git.mergePlan':{
       const {cwd,...intent}=sdk.GitMergePlanParamsSchema.strict().parse(p);return service.plan(cwd,{...intent,action:'merge'},user);
     }
     case 'git.pushPlan':{
       const {cwd,branch,...intent}=sdk.GitPushPlanParamsSchema.strict().parse(p);return service.plan(cwd,{...intent,sourceBranch:branch,action:'push'},user);
     }
     case 'git.commitExecute':case 'git.mergeExecute':case 'git.pushExecute':{
       const q=method==='git.commitExecute'?sdk.GitCommitExecuteParamsSchema.strict().parse(p):sdk.GitTargetExecuteParamsSchema.strict().parse(p);
       if('targets' in q)for(const t of p.targets as object[])check(Object.keys(t).every(k=>k==='targetKey'||k==='paths'),'INVALID_PARAMS');
       return service.execute(method.slice(4,-7),q,user);
     }
     case 'collab.operation':return service.operation(sdk.CollabOperationParamsSchema.strict().parse(p).operationId,user);
     case 'collab.reconcile':{
       const q=sdk.CollabReconcileParamsSchema.strict().parse(p);return service.reconcile(q.operationId,q.expectedPlanFingerprint,user);
     }
     case 'git.approvalCancel':{
       const {approvalId}=sdk.GitApprovalCancelParamsSchema.parse(p);
       check(user.local&&!user.remote,'UNSUPPORTED_BY_SOURCE');
       const cancelled=!!approvalId && approvalId.startsWith('git_') && !!daemonDb.getApproval(approvalId)?.actionType.startsWith('git.') && daemonDb.resolveApproval(approvalId,false,'client');
       if(cancelled)this.events.broadcast({type:'approval.resolved',approvalId,approved:false});
       return {cancelled};
     }
     default:throw new GitCollabError('UNSUPPORTED_BY_SOURCE','不提供破坏性丢弃');
   }
 }
}
