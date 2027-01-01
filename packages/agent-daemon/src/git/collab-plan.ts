import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIT_PLAN_TTL_MS, type GitCommitTargetPlan, type GitMergePlan, type GitOperationPlan, type GitPlanIntent, type GitPushPlan, type CollabStatusResult } from '@myagent/protocol-sdk';
import { check, digest, head, indexDigest, raw, scan, sensitive, snapshot, status, writable, type Scope } from './collab-scan.js';
import { runGit, runGitResult } from './exec.js';
import { computePlanId, computeTargetKey, computeSecondConfirmToken } from './operation-journal.js';
import { assertNotInternalBranch, isValidBranchName } from './task-branch-map.js';
import { GitCollabError } from './errors.js';

export type Target = GitCommitTargetPlan | GitMergePlan | GitPushPlan;
export type Plan = Omit<GitOperationPlan,'targets'> & {targets: Target[]};
export const fingerprint = (ts:Target[]) => ts.length===1 ? ts[0].fingerprint : digest(ts.map(t=>t.fingerprint));
export function remoteIdentity(cwd:string,remote:string) {
  check(/^[a-zA-Z0-9_][\w.-]*$/.test(remote) && runGit(cwd,['remote']).split('\n').includes(remote),'REMOTE_NOT_FOUND');
  const urls=runGit(cwd,['remote','get-url','--push','--all',remote]).split('\n');
  check(urls.length===1 && urls[0]===runGit(cwd,['remote','get-url',remote]) && !/^[\w-]+::|^[-]|[\r\n]/.test(urls[0]),'REMOTE_NOT_FOUND','需要唯一且一致的读写地址');
  const mirror=runGitResult(cwd,['config','--bool',`remote.${remote}.mirror`]);
  check(!mirror.ok || mirror.stdout==='false','REMOTE_FORCE_FORBIDDEN');
  return digest(urls);
}
function remoteHeads(cwd: string, remote: string, branch?: string) {
  const output = runGit(cwd, ['ls-remote', '--refs', remote, branch ? head(branch) : 'refs/heads/*'],
    { env: { GIT_TERMINAL_PROMPT: '0' } });
  const tips = new Map<string, string>();
  for (const row of output.split('\n').filter(Boolean)) {
    const [sha, ref] = row.split('\t');
    check(ref?.startsWith('refs/heads/') && !tips.has(ref) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha), 'PUSH_UNCERTAIN');
    tips.set(ref, sha);
  }
  return tips;
}
export function remoteHead(cwd:string,remote:string,branch:string) {
  return remoteHeads(cwd, remote, branch).get(head(branch)) ?? null;
}

// A new branch does not resend the entire project. Exclude only history
// reachable from live remote tips whose objects are verifiable locally.
// Stale tracking refs, unknown tips and other remotes prove nothing.
const historyEnv = { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' };
function unpublishedRange(cwd: string, sha: string, tips: Map<string, string>) {
  const ids = [...new Set(tips.values())];
  if (!ids.length) return sha;
  const types = runGit(cwd, ['cat-file', '--batch-check=%(objecttype)'], {
    input: ids.join('\n') + '\n', env: historyEnv
  }).split('\n');
  check(types.length === ids.length, 'PUSH_UNCERTAIN');
  return [sha, ...ids.filter((_, index) => types[index] === 'commit').map(id => '^' + id)].join('\n');
}
function history(cwd: string, range: string, ...args: string[]) {
  // Revision inputs consist only of checked object IDs. Keep large sets of
  // exclusions off argv and use the same set for inspection and approval.
  return runGit(cwd, ['log', ...args, '--stdin'], { raw: true, input: range + '\n', env: historyEnv });
}
function commits(cwd:string,range:string) {
  return history(cwd,range,'--format=%H%x09%s').split('\n').filter(Boolean).map(line=>{
    const i=line.indexOf('\t'); return {sha:line.slice(0,i),subject:line.slice(i+1)};
  });
}
function checkHistory(cwd:string, range:string) {
  const files=history(cwd,range,'--format=','--name-only','--no-renames','--diff-filter=AMT','-m','-z').split('\0');
  check(!files.some(sensitive),'PATH_NOT_IN_PLAN','提交范围包含敏感路径，需人工核查');
}
function local(cwd:string,s:CollabStatusResult,name?:string) {
  check(name && !name.startsWith('refs/') && isValidBranchName(cwd,name),'INVALID_PARAMS');
  assertNotInternalBranch(name);
  const b=s.branches.find(b=>b.name===name);
  check(b,'BRANCH_NOT_FOUND');
  return b;
}
// merge-tree writes synthetic objects even for a dry run. Keep them outside the repository.
function previewMerge(cwd:string,common:string,base:string,source:string){
  const objects=fs.mkdtempSync(path.join(os.tmpdir(),'collab-preview-'));
  try {
    const alternates=path.join(common,'objects');
    check(!alternates.includes(path.delimiter),'INVALID_PARAMS');
    return runGitResult(cwd,['merge-tree','--write-tree','--name-only','-z',base,source],{raw:true,env:{GIT_OBJECT_DIRECTORY:objects,GIT_ALTERNATE_OBJECT_DIRECTORIES:alternates}});
  }finally{fs.rmSync(objects,{recursive:true,force:true});}
}
function merge(cwd:string,s:CollabStatusResult,i:GitPlanIntent):GitMergePlan {
  const a=local(cwd,s,i.sourceBranch), b=local(cwd,s,i.targetBranch);
  check(a.name!==b.name && b.worktrees.length<=1,'INVALID_PARAMS');
  const w=s.worktrees.find(w=>w.branch===b.name);
  const strategy=!w && i.allowTempIntegration?'temp-integration-branch':'merge-no-ff';
  const rows=w && w.access==='ok' && !w.stale?status(w.worktreePath):[];
  const range=`${b.sha}..${a.sha}`, list=commits(cwd,range);
  const requiresSecondConfirm=b.protected || !w;
  const t:GitMergePlan={targetKey:computeTargetKey(w?.worktreePath??s.repo.commonDir,b.name),repoId:s.repo.repoId,sourceBranch:a.name,sourceSha:a.sha,targetBranch:b.name,targetSha:b.sha,targetWorktreePath:w?.worktreePath??null,strategy,commits:list,changedFiles:raw(cwd,'diff','--name-only','-z',b.sha,a.sha,'--').split('\0').filter(Boolean).length,alreadyMerged:!list.length,conflicts:[],wouldConflict:false,targetProtected:b.protected,targetDirty:!!rows.length,requiresSecondConfirm,fingerprint:''};
  try {
    if(w) writable(w); else check(i.allowTempIntegration,'NO_TARGET_WORKTREE');
    check(!rows.length,'BLOCKED_DIRTY');
    check(list.length,'ALREADY_MERGED');
    checkHistory(cwd,range);
    const preview=previewMerge(cwd,s.repo.commonDir,b.sha,a.sha);
    if(!preview.ok){
      const [tree,...paths]=preview.stdout.split('\0\0')[0].split('\0');
      if(!/^[0-9a-f]{40,64}$/.test(tree)||!paths.length) throw preview.error;
      t.conflicts=paths; t.wouldConflict=true;
    }
  } catch(e){if(!(e instanceof GitCollabError)) throw e; t.blockReason=e.toOperationError();}
  t.fingerprint=digest([t,rows,w && !t.blockReason?indexDigest(w.worktreePath):null]);
  return t;
}
function push(cwd:string,s:CollabStatusResult,i:GitPlanIntent):GitPushPlan {
  const b=local(cwd,s,i.sourceBranch??runGit(cwd,['branch','--show-current']));
  const remote=i.remote??'origin', address=remoteIdentity(cwd,remote);
  const tips = remoteHeads(cwd, remote);
  const before = tips.get(head(b.name)) ?? null;
  const t:GitPushPlan={targetKey:computeTargetKey(remote,b.name),repoId:s.repo.repoId,remote,localBranch:b.name,localSha:b.sha,remoteBranch:b.name,remoteExists:!!before,createsRemoteBranch:!before,setUpstream:i.setUpstream??true,beforeRemoteSha:before,commits:[],targetProtected:b.protected,requiresSecondConfirm:b.protected||!before,fingerprint:''};
  if(before && !runGitResult(cwd,['merge-base','--is-ancestor',before,b.sha]).ok) t.blockReason={code:'PUSH_NOT_FAST_FORWARD',message:'远端提交未知或非快进，请先同步'};
  else {
    const range=before?`${before}..${b.sha}`:unpublishedRange(cwd,b.sha,tips);
    checkHistory(cwd,range);
    t.commits=commits(cwd,range);
  }
  t.fingerprint=digest([t,address]); return t;
}
export function makePlan(cwd:string,i:GitPlanIntent,scope:Scope,createdAt=Date.now()):Plan {
  const s=scan(cwd,scope), {repo}=s;
  check(!repo.isolated,'ISOLATED_REPO'); check(!s.truncated,'TARGET_BUSY');
  const action=i.action;
  check(action==='merge'||action==='push'||action==='commit','UNSUPPORTED_BY_SOURCE');
  const targets:Target[]=[], excludes:Plan['excludes']=[];
  if(action==='commit') {
    check(!i.targetBranch && !i.sourceBranch && !i.remote && i.setUpstream===undefined && !i.allowTempIntegration,'INVALID_PARAMS');
    const select=i.targets??i.targetBranches?.map(branch=>({branch,worktreePath:undefined}));
    check(!(i.targets && i.targetBranches) && (!select || select.length),'INVALID_PARAMS');
    const trees=select?select.map(r=>{
      check(r.branch||r.worktreePath,'INVALID_PARAMS');
      const matches=s.worktrees.filter(w=>(!r.branch||r.branch===w.branch)&&(!r.worktreePath||r.worktreePath===w.worktreePath));
      check(matches.length===1,'CROSS_REPO_REF');return matches[0];
    }):s.worktrees;
    check(new Set(trees).size===trees.length,'INVALID_PARAMS');
    const individual = i.targets?.some(t => t.message !== undefined);
    if (individual) check(i.message === undefined && i.targets!.every(t => t.message?.trim() && !t.message.includes('\0')), 'INVALID_PARAMS');
    for(const [index,w] of trees.entries()){
      const {worktreePath,branch,headSha}=w;
      try {
        writable(w);check(branch && headSha,'WORKTREE_INACCESSIBLE');assertNotInternalBranch(branch);
        const snap=snapshot(worktreePath,!!i.includeUntracked);
        for(const item of snap.excluded) excludes.push(item);
        const t:GitCommitTargetPlan={targetKey:computeTargetKey(worktreePath,branch),worktreePath,branch,source:w.source,headSha,indexDigest:snap.indexDigest,files:snap.files,fingerprint:'',requiresSecondConfirm:false};
        if(!snap.files.some(f=>f.selected)) t.blockReason={code:'NOTHING_TO_COMMIT',message:'没有选中的修改'};
        t.snapshotFingerprint=digest([repo.repoId,t,snap.statusDigest,w.upstream,w.counts]);
        if (individual) t.message = i.targets![index].message;
        t.fingerprint=digest([t.snapshotFingerprint,t.message ?? i.message]);
        targets.push(t);
      }catch(e){if(select||!(e instanceof GitCollabError))throw e; excludes.push({kind:'worktree',label:worktreePath,reason:e.code});}
    }
  } else {
    check(!i.targets && !i.targetBranches && !i.message && !i.includeUntracked,'INVALID_PARAMS');
    if(action==='push') check(!i.allowTempIntegration && (!i.targetBranch || i.targetBranch===i.sourceBranch),'INVALID_PARAMS');
    else check(!i.remote && i.setUpstream===undefined,'INVALID_PARAMS');
    targets.push(action==='merge'?merge(cwd,s,i):push(cwd,s,i));
  }
  for(const t of targets) if(t.requiresSecondConfirm)t.secondConfirmToken=computeSecondConfirmToken(t.fingerprint);
  const planId=computePlanId(action,fingerprint(targets),{cwd,i,createdAt});
  return {action,repo,planId,planFingerprint:fingerprint(targets),targets,excludes,message:i.message,createdAt,expiresAt:createdAt+GIT_PLAN_TTL_MS,requiresSecondConfirm:targets.some(t=>t.requiresSecondConfirm),effects:{touchesWorktree:action!=='push',createsCommit:action!=='push',leavesMachine:action==='push',reversible:action!=='push'}};
}
