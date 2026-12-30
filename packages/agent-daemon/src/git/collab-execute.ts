import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import type { GitCommitTargetPlan, GitMergePlan, GitPushPlan, GitOperationTargetReceipt } from '@myagent/protocol-sdk';
import { check, head, raw, sensitive, status } from './collab-scan.js';
import { remoteHead, remoteIdentity } from './collab-plan.js';
import { runGit, runGitResult } from './exec.js';
import { tempIntegrationBranch, tempIntegrationWorktreePath } from './task-branch-map.js';
import { listWorktreesDetailed } from './worktrees.js';
import { assertPathsInsideWorktree } from './path-guard.js';
import { GitCollabError } from './errors.js';

export type Gate = (cwd:string,stage:'build'|'test')=>Promise<void>;
// Only operator-configured executables. No RPC/repository-supplied command line or shell.
export const configuredGate:Gate=async(cwd,stage)=>{
 const executable=process.env[`OCIRA_GIT_${stage.toUpperCase()}_GATE`];
 check(executable && path.isAbsolute(executable),'UNSUPPORTED_BY_SOURCE',`未配置 ${stage} 门禁`);
 try {await promisify(execFile)(executable,[],{cwd,timeout:300000,maxBuffer:4194304});}
 catch {throw new GitCollabError('HOOK_FAILED',`${stage} 门禁未通过`);}
};
function identity(cwd:string){
 for(const key of ['user.name','user.email']){
   const r=runGitResult(cwd,['config','--get',key]);
   check(r.ok && r.stdout,'IDENTITY_MISSING',`缺少 ${key}`);
 }
}
export function commit(t:GitCommitTargetPlan,paths:string[],message:string,out:GitOperationTargetReceipt){
 const cwd=t.worktreePath;
 identity(cwd);assertPathsInsideWorktree(cwd,paths);
 const options={env:{GIT_LITERAL_PATHSPECS:'1'}};
 // --only avoids accidentally committing an unrelated (even sensitive) staged file.
 const add=paths.filter(p=>!t.files.some(f=>f.path===p&&f.group==='staged'&&!fs.existsSync(path.join(cwd,p))));
 if(add.length)runGit(cwd,['add','--',...add],options);
 check(runGit(cwd,['rev-parse','HEAD'])===t.headSha && runGit(cwd,['symbolic-ref','HEAD'])===head(t.branch),'PLAN_STALE');
 const result=runGitResult(cwd,['commit','--only','-m',message,'--',...paths],options);
 if(!result.ok)throw new GitCollabError(result.error.code==='GIT_LOCKED'?'GIT_LOCKED':'HOOK_FAILED','提交失败，请核对钩子及暂存区');
 out.afterSha=runGit(cwd,['rev-parse','HEAD']);
 const changed=raw(cwd,'diff','--name-only','--no-renames','-z',t.headSha,out.afterSha,'--').split('\0').filter(Boolean);
 out.files=changed.length;
 check(runGit(cwd,['rev-parse','HEAD^'])===t.headSha && changed.length && changed.every(p=>paths.includes(p)),'OPERATION_STATE_INVALID','提交后范围异常，请人工核验');
}
export async function merge(cwd:string,common:string,id:string,t:GitMergePlan,out:GitOperationTargetReceipt,gate:Gate,recheck:()=>void){
 check(!t.wouldConflict,'MERGE_CONFLICT_ABORTED','存在冲突，已暂停；请人工处理后重新规划');
 const dir=tempIntegrationWorktreePath(common,id), branch=tempIntegrationBranch(id);
 check(!fs.existsSync(dir) && !fs.lstatSync(path.dirname(dir),{throwIfNoEntry:false})?.isSymbolicLink(),'TARGET_BUSY');
 identity(cwd);
 const temporary=t.strategy==='temp-integration-branch';
 // The default strategy tests a detached candidate, without creating any auxiliary branch.
 runGit(cwd,['worktree','add',...(temporary?['-b',branch]:['--detach']),dir,t.targetSha]);
 let candidate=t.targetSha;
 try {
   const result=runGitResult(dir,['-c','rerere.enabled=false','merge','--no-ff','--no-autostash','--no-overwrite-ignore','-m',`Merge ${t.sourceBranch} into ${t.targetBranch}`,t.sourceSha]);
   if(!result.ok){
     if(runGitResult(dir,['rev-parse','--verify','MERGE_HEAD']).ok){
       check(runGitResult(dir,['merge','--abort']).ok,'MERGE_ABORT_FAILED');
       throw new GitCollabError('MERGE_CONFLICT_ABORTED','合并冲突，已暂停');
     }
     throw result.error;
   }
   candidate=runGit(dir,['rev-parse','HEAD']);
   check(runGit(dir,['show','-s','--format=%P',candidate])===`${t.targetSha} ${t.sourceSha}`,'PLAN_STALE');
   check(!raw(dir,'diff','--name-only','--diff-filter=AMT','-z',t.targetSha,candidate,'--').split('\0').some(sensitive),'PATH_NOT_IN_PLAN');
   for(const stage of ['build','test'] as const){
     await gate(dir,stage);
     check(runGit(dir,['rev-parse','HEAD'])===candidate && !status(dir).length,'PLAN_STALE','门禁改变了集成快照');
   }
   recheck();
   if(t.targetWorktreePath){
     const dest=t.targetWorktreePath;
     check(!status(dest).length && runGit(dest,['symbolic-ref','HEAD'])===head(t.targetBranch) && runGit(dest,['rev-parse','HEAD'])===t.targetSha,'PLAN_STALE');
     runGit(dest,['merge','--ff-only','--no-autostash','--no-overwrite-ignore',candidate]);
   }else{
     const trees=listWorktreesDetailed(cwd);
     check(temporary && !trees.truncated && !trees.entries.some(w=>w.branch===t.targetBranch),'TARGET_BUSY');
     runGit(cwd,['update-ref',head(t.targetBranch),candidate,t.targetSha]);
   }
   out.afterSha=runGit(cwd,['rev-parse',head(t.targetBranch)]);
   check(out.afterSha===candidate,'OPERATION_STATE_INVALID');
 } finally {
   // No force-remove, and only delete our own ref if it still points at our candidate.
   if(!runGitResult(cwd,['worktree','remove',dir]).ok || (temporary && !runGitResult(cwd,['update-ref','-d',head(branch),candidate]).ok)) out.cleanupPending=true;
 }
}
export function push(cwd:string,t:GitPushPlan,address:string,out:GitOperationTargetReceipt){
 check(remoteIdentity(cwd,t.remote)===address && remoteHead(cwd,t.remote,t.remoteBranch)===t.beforeRemoteSha,'PLAN_STALE');
 const ref=head(t.remoteBranch);
 const r=runGitResult(cwd,['push','--no-follow-tags','--recurse-submodules=no',t.remote,`${t.localSha}:${ref}`],{timeoutMs:120000,env:{GIT_TERMINAL_PROMPT:'0'}});
 if(!r.ok && ['PUSH_NOT_FAST_FORWARD','PUSH_NO_PERMISSION','PUSH_REJECTED_OTHER','REMOTE_FORCE_FORBIDDEN'].includes(r.error.code))throw r.error;
 try {
   check(r.ok && remoteIdentity(cwd,t.remote)===address && remoteHead(cwd,t.remote,t.remoteBranch)===t.localSha,'PUSH_UNCERTAIN');
 }catch{throw new GitCollabError('PUSH_UNCERTAIN','请核验远端，不要重复推送');}
 out.afterSha=t.localSha;out.pushedCommits=t.commits.length;
 if(t.setUpstream){
   const tracking=`refs/remotes/${t.remote}/${t.remoteBranch}`;
   if(!runGitResult(cwd,['branch',`--set-upstream-to=${tracking}`,t.localBranch]).ok)out.cleanupPending=true;
 }
}
