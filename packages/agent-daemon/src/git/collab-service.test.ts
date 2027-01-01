import {it,expect,afterEach,beforeEach,vi} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import {migrateGitCollab} from '../db/schema/git-collab.js';
import {SqliteJournal} from './sqlite-journal.js';
import {CollabService,approvalCheck,type Approval} from './collab-service.js';
import {fingerprint,type Plan} from './collab-plan.js';
import {runGit} from './exec.js';
import {sensitive} from './collab-scan.js';
import {beginExecution,recordTargetResult,finalizeOperation} from './operation-journal.js';
import {remoteIdentity} from './collab-plan.js';
let dir:string,cwd:string,wt:string,bare:string,service:CollabService,db:Database.Database,journal:SqliteJournal;
let approval:Approval|undefined;
const user={local:true,remote:false};
const git=(...args:string[])=>runGit(cwd,args);
const write=(root:string,file:string,data:string)=>fs.writeFileSync(path.join(root,file),data);
const gate=vi.fn(async(_cwd:string,_stage:string)=>{});
function params(plan:Plan){
 const t=plan.targets[0],planFingerprint=fingerprint(plan.targets);
 approval={status:'approved',resolved_by:'client',resolved_at:Date.now(),task_id:`git:${plan.repo.repoId}`,action_type:`git.${plan.action}`,payload:JSON.stringify({planId:plan.planId,planFingerprint,action:plan.action,repoId:plan.repo.repoId,targets:[{targetKey:t.targetKey}],expiresAt:plan.expiresAt})};
 return {planId:plan.planId,planFingerprint,targetKey:t.targetKey,origin:'desktop' as const,approvalId:'ok',confirmToken:t.secondConfirmToken};
}
beforeEach(()=>{
 dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'collab-')));cwd=path.join(dir,'repo');wt=path.join(dir,'other tree');bare=path.join(dir,'local.git');fs.mkdirSync(cwd);
 vi.stubEnv('GIT_CONFIG_GLOBAL',path.join(dir,'none'));vi.stubEnv('GIT_CONFIG_NOSYSTEM','1');vi.stubEnv('GIT_ALLOW_PROTOCOL','file');
 git('init','-b','main');git('config','user.name','Test');git('config','user.email','test@example.invalid');
 write(cwd,'file','one');git('add','file');git('commit','-m','initial');git('worktree','add','-b','topic',wt);
 db=new Database(':memory:');migrateGitCollab(db);migrateGitCollab(db);journal=new SqliteJournal(db);gate.mockClear();approval=undefined;
 service=new CollabService({journal,scope:()=>({registeredProjects:[dir],allowTmpdir:true}),approval:()=>approval,gate});
});
afterEach(()=>{db?.close();fs.rmSync(dir,{recursive:true,force:true});vi.unstubAllEnvs();});
function topic(){write(wt,'file','topic');runGit(wt,['commit','-am','topic']);}
it('filters secrets and rejects automated approvals',()=>{
 for(const name of ['.env.local','a/.ssh/id_rsa','credentials.json','x/p.key']) expect(sensitive(name)).toBe(true);
 expect(()=>approvalCheck({status:'approved',resolved_at:Date.now(),resolved_by:'policy:local-auto'} as Approval,params(service.plan(cwd,{action:'commit'},user)),{} as Plan,[])).toThrow('APPROVAL_REQUIRED');
});
it('scans and commits only selected literal paths across worktrees, preserving unrelated staged secrets',async()=>{
 write(cwd,'file','two');write(cwd,'.env','hidden');git('add','.env');write(wt,'file','new');write(wt,'a*','yes');write(wt,'abc','no');
 const s=service.status(cwd,user);expect(s.summary.pendingTracked).toBe(3);expect(s.worktrees[1].counts.untracked).toBe(2);
 const plan=service.plan(cwd,{action:'commit',includeUntracked:true,message:'selected'},user);
 const q={planId:plan.planId,planFingerprint:fingerprint(plan.targets),origin:'desktop' as const,targets:plan.targets.map(t=>({targetKey:t.targetKey,paths:'branch' in t && t.branch==='topic'?['file','a*']:['file']}))};
 await expect(service.execute('commit',{...q,targets:[{targetKey:q.targets[0].targetKey,paths:['.env']}]},user)).rejects.toMatchObject({code:'PATH_NOT_IN_PLAN'});
 const result=await service.execute('commit',q,user);expect(result.targets.map(t=>t.error)).toEqual([undefined,undefined]);expect(result.state).toBe('done');
 expect(git('diff','--cached','--name-only')).toBe('.env');expect(git('ls-tree','-r','--name-only','topic')).toBe('a*\nfile');
 expect((await service.execute('commit',q,user)).replayed).toBe(true);expect(service.operation(result.operationId!,user).targets).toHaveLength(2);
},60000);
it('rejects same-status content drift, scope escape and fake desktop origin',async()=>{
 write(cwd,'file','2');const plan=service.plan(cwd,{action:'commit',message:'test',targetBranches:['main']},user);
 const q={planId:plan.planId,planFingerprint:fingerprint(plan.targets),origin:'desktop' as const,targets:[{targetKey:plan.targets[0].targetKey}]};
 expect(()=>service.status(path.dirname(dir),user)).toThrow('PROJECT_OUT_OF_SCOPE');
 await expect(service.execute('commit',q,{local:false,remote:true})).rejects.toMatchObject({code:'APPROVAL_SCOPE_MISMATCH'});
 write(cwd,'file','3');await expect(service.execute('commit',q,user)).rejects.toMatchObject({code:'PLAN_STALE'});expect(git('diff','--cached')).toBe('');
},30000);
it('pauses conflicts and never updates the target',async()=>{
 topic();write(cwd,'file','main');git('commit','-am','main');const before=git('rev-parse','HEAD');
 const plan=service.plan(cwd,{action:'merge',sourceBranch:'topic',targetBranch:'main'},user);
 expect(plan.targets[0]).toMatchObject({wouldConflict:true,conflicts:['file']});
 const result=await service.execute('merge',params(plan),user);expect(result.targets[0].error?.code).toBe('MERGE_CONFLICT_ABORTED');expect(git('rev-parse','HEAD')).toBe(before);expect(gate).not.toHaveBeenCalled();
},30000);
it.each([true,false])('promotes only tested two-parent candidate; temp=%s',async temp=>{
 topic();if(temp)git('branch','release');const targetBranch=temp?'release':'main';
 const plan=service.plan(cwd,{action:'merge',sourceBranch:'topic',targetBranch,allowTempIntegration:temp},user);
 const q=params(plan);await expect(service.execute('merge',{...q,confirmToken:undefined},user)).rejects.toMatchObject({code:'SECOND_CONFIRM_REQUIRED'});
 await expect(service.execute('merge',{...q,approvalId:undefined},user)).rejects.toMatchObject({code:'APPROVAL_REQUIRED'});
 const result=await service.execute('merge',q,user);expect(result.targets[0].error).toBeUndefined();expect(result.state).toBe('done');expect(gate.mock.calls.map(c=>c[1])).toEqual(['build','test']);
 expect(git('show','-s','--format=%P',targetBranch).split(' ')).toHaveLength(2);expect(git('branch','--list','orica/integ/*')).toBe('');expect(git('worktree','list')).not.toContain('myagent-integ');
},60000);
it('gate failure leaves main unchanged',async()=>{
 topic();const before=git('rev-parse','HEAD');gate.mockRejectedValueOnce(new Error('stop'));
 const plan=service.plan(cwd,{action:'merge',sourceBranch:'topic',targetBranch:'main'},user);
 expect((await service.execute('merge',params(plan),user)).state).toBe('failed');expect(git('rev-parse','HEAD')).toBe(before);
},30000);
it('pushes one pinned ref to a local bare repository and reconciles without re-push',async()=>{
 topic();git('init','--bare',bare);git('remote','add','origin',bare);
 const plan=service.plan(cwd,{action:'push',sourceBranch:'topic'},user);const q=params(plan);
 const result=await service.execute('push',q,user);expect(result.targets[0].error).toBeUndefined();expect(runGit(bare,['for-each-ref','--format=%(refname)'])).toBe('refs/heads/topic');
 const s=service.status(cwd,user);expect(s.branches.find(b=>b.name==='topic')?.ahead).toBe(0);expect(s.branches.some(b=>b.name==='refs/remotes/origin/topic')).toBe(true);
 const r=beginExecution(journal,{planId:'uncertain',repoId:s.repo.repoId,action:'push',planFingerprint:'x',requestJson:JSON.stringify({cwd,remote:'origin',address:remoteIdentity(cwd,'origin'),branch:'topic',sha:git('rev-parse','topic')})});
 if(r.replayed)throw Error();recordTargetResult(journal,r.operationId,{targetKey:'t',status:'uncertain'});finalizeOperation(journal,r.operationId);
 expect((await service.reconcile(r.operationId,'x',user)).state).toBe('done');
},60000);
it('checks only unpublished history when creating a new remote task branch', async () => {
  write(cwd, '.env.example', 'EXAMPLE=placeholder');
  git('add', '.env.example'); git('commit', '-qm', 'published setup');
  git('init', '--bare', bare); git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', 'main');
  runGit(wt, ['merge', '--ff-only', 'main']);
  topic();
  const plan = service.plan(cwd, { action: 'push', sourceBranch: 'topic' }, user);
  expect(plan.targets[0]).toMatchObject({ createsRemoteBranch: true, beforeRemoteSha: null,
    commits: [{ sha: git('rev-parse', 'topic'), subject: 'topic' }] });
  const result = await service.execute('push', params(plan), user);
  expect(result.state).toBe('done');
  expect(runGit(bare, ['rev-parse', 'topic'])).toBe(git('rev-parse', 'topic'));
  expect(runGit(bare, ['rev-parse', 'main'])).toBe(git('rev-parse', 'main'));
}, 30000);

it('never trusts a local tracking ref to exclude unpublished sensitive commits', () => {
  git('init', '--bare', bare); git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', 'main');
  write(wt, '.env.local', 'EXAMPLE=placeholder');
  runGit(wt, ['add', '.env.local']); runGit(wt, ['commit', '-qm', 'private']);
  git('update-ref', 'refs/remotes/origin/stale', git('rev-parse', 'topic'));
  runGit(wt, ['rm', '-q', '.env.local']); runGit(wt, ['commit', '-qm', 'removed']);
  expect(() => service.plan(cwd, { action: 'push', sourceBranch: 'topic' }, user)).toThrow('敏感路径');
  expect(runGit(bare, ['for-each-ref', '--format=%(refname)'])).toBe('refs/heads/main');
}, 30000);

it('invalidates the reviewed commit set if a published base disappears before branch creation', async () => {
  topic();
  git('init', '--bare', bare); git('remote', 'add', 'origin', bare);
  git('push', '-q', 'origin', 'main');
  const plan = service.plan(cwd, { action: 'push', sourceBranch: 'topic' }, user);
  const approval = params(plan);
  runGit(bare, ['update-ref', '-d', 'refs/heads/main']);
  await expect(service.execute('push', approval, user)).rejects.toMatchObject({ code: 'PLAN_STALE' });
  expect(runGit(bare, ['for-each-ref'])).toBe('');
}, 30000);

it('rejects expired or mismatched approval before a remote write',async()=>{
 topic();git('init','--bare',bare);git('remote','add','origin',bare);
 const plan=service.plan(cwd,{action:'push',sourceBranch:'topic'},user),q=params(plan);
 approval!.resolved_at=Date.now()-301000;
 await expect(service.execute('push',q,user)).rejects.toMatchObject({code:'APPROVAL_EXPIRED'});
 approval!.resolved_at=Date.now();approval!.action_type='git.merge';
 await expect(service.execute('push',q,user)).rejects.toMatchObject({code:'APPROVAL_SCOPE_MISMATCH'});
 expect(runGit(bare,['for-each-ref'])).toBe('');
},30000);
it('detects a remote change after approval without updating the remote',async()=>{
 topic();git('init','--bare',bare);git('remote','add','origin',bare);
 const plan=service.plan(cwd,{action:'push',sourceBranch:'topic'},user),q=params(plan);
 git('push','origin','main:refs/heads/topic');
 await expect(service.execute('push',q,user)).rejects.toMatchObject({code:'PLAN_STALE'});
 expect(runGit(bare,['rev-parse','topic'])).toBe(git('rev-parse','main'));
},30000);
it('continues after a failing pre-commit hook without losing staged changes',async()=>{
 write(cwd,'file','first');write(wt,'file','second');const hook=path.join(cwd,'.git/hooks/pre-commit');
 fs.writeFileSync(hook,'#!/bin/sh\ntest "$(git branch --show-current)" != main\n',{mode:0o755});
 const plan=service.plan(cwd,{action:'commit',message:'changes'},user);
 const result=await service.execute('commit',{origin:'desktop',planId:plan.planId,planFingerprint:fingerprint(plan.targets),targets:plan.targets.map(t=>({targetKey:t.targetKey}))},user);
 expect(result.targets[0].error?.code).toBe('HOOK_FAILED');expect(result.targets[1].status).toBe('done');expect(git('diff','--cached','--name-only')).toBe('file');
},30000);
it('rejects dirty targets and rechecks approvals after the gate',async()=>{
 topic();const before=git('rev-parse','HEAD');const intent={action:'merge' as const,sourceBranch:'topic',targetBranch:'main'};
 write(cwd,'scratch','dirty');expect(service.plan(cwd,intent,user).targets[0].blockReason?.code).toBe('BLOCKED_DIRTY');fs.unlinkSync(path.join(cwd,'scratch'));
 const plan=service.plan(cwd,intent,user);gate.mockImplementationOnce(async()=>{approval!.resolved_at-=310000;});
 const result=await service.execute('merge',params(plan),user);expect(result.targets[0].error?.code).toBe('APPROVAL_EXPIRED');expect(git('rev-parse','HEAD')).toBe(before);
},30000);

it('binds independent messages without changing the preview digest and executes only chosen paths', async () => {
  write(cwd,'file','main edit');write(wt,'file','topic edit');write(wt,'new.md','optional');
  const opts={action:'commit' as const,includeUntracked:true,targets:[{worktreePath:cwd},{worktreePath:wt}]};
  const preview=service.plan(cwd,opts,user);
  const bound=service.plan(cwd,{...opts,targets:opts.targets.map((t,i)=>({...t,message:i?'topic text':'main text'}))},user);
  expect(bound.planFingerprint).toBe(fingerprint(bound.targets));
  expect(bound.targets[0]).toMatchObject({files:[{path:'file',additions:1,deletions:1}]});
  expect(bound.planFingerprint).not.toBe(preview.planFingerprint);
  for (let i=0;i<2;i++) {
    const a=preview.targets[i],b=bound.targets[i];
    expect('files' in a && a.snapshotFingerprint).toBe('files' in b && b.snapshotFingerprint);
    expect('files' in a && a.snapshotFingerprint).toBeTruthy();
  }
  const request={planId:bound.planId,planFingerprint:bound.planFingerprint!,origin:'desktop' as const,
    targets:bound.targets.map(t=>({targetKey:t.targetKey,paths:['file']}))};
  await expect(service.execute('commit',{...request,message:'override'},user)).rejects.toMatchObject({code:'PLAN_STALE'});
  const receipt=await service.execute('commit',request,user);
  expect(receipt.targets.map(t=>t.status)).toEqual(['done','done']);
  expect(git('log','-1','--format=%s')).toBe('main text');
  expect(runGit(wt,['log','-1','--format=%s'])).toBe('topic text');
  expect(runGit(wt,['status','--porcelain'])).toBe('?? new.md');
},30000);

it('new-file-only preview can select a single literal path and invalidates on same-size edits',async()=>{
  write(wt,'draft','abc');write(wt,'skip','def');
  const opts={action:'commit' as const,targets:[{worktreePath:wt,message:'draft only'}],includeUntracked:true};
  const original=service.plan(cwd,opts,user);
  const request=(p:Plan)=>({planId:p.planId,planFingerprint:p.planFingerprint!,origin:'desktop' as const,
    targets:[{targetKey:p.targets[0].targetKey,paths:['draft']}]});
  write(wt,'draft','xyz');
  await expect(service.execute('commit',request(original),user)).rejects.toMatchObject({code:'PLAN_STALE'});
  const fresh=service.plan(cwd,opts,user);
  expect((await service.execute('commit',request(fresh),user)).state).toBe('done');
  expect(runGit(wt,['status','--porcelain'])).toBe('?? skip');
},30000);

it('returns a pending approval reference only to the local desktop, and never merges just for requesting it',async()=>{
  topic();
  const requestApproval=vi.fn(()=>'git_test_ticket');
  const local=new CollabService({journal,scope:()=>({registeredProjects:[dir],allowTmpdir:true}),approval:()=>approval,requestApproval,gate});
  const plan=local.plan(cwd,{action:'merge',sourceBranch:'topic',targetBranch:'main'},user);
  const q=params(plan);approval=undefined;
  const before=git('rev-parse','HEAD');
  const error=await local.execute('merge',{...q,approvalId:undefined},user).catch(err=>err);
  expect(error.toOperationError()).toMatchObject({code:'APPROVAL_REQUIRED',detail:{approvalId:'git_test_ticket'}});
  expect(git('rev-parse','HEAD')).toBe(before);
  expect(requestApproval).toHaveBeenCalledTimes(1);
  params(plan);
  expect((await local.execute('merge',{...q,approvalId:'git_test_ticket'},user)).state).toBe('done');
},30000);

it('retains all literal path versions across batches without including credentials',()=>{
  for(let i=0;i<270;i++) write(cwd,'draft '+i+'.txt','first');
  write(cwd,'.env.local','secret');
  const opts={action:'commit' as const,targets:[{worktreePath:cwd}],includeUntracked:true};
  const a=service.plan(cwd,opts,user);
  expect(a.targets[0]).toMatchObject({files:expect.arrayContaining([expect.objectContaining({path:'draft 269.txt'})])});
  expect('files' in a.targets[0] && a.targets[0].files).toHaveLength(270);
  expect(a.excludes.map(e=>e.label)).toContain('.env.local');
  write(cwd,'draft 99.txt','other');
  expect(service.plan(cwd,opts,user).planFingerprint).not.toBe(a.planFingerprint);
},15000);

it('resumes the all-branch command through separate local approvals, skips clean trees and pushes only main', async () => {
  const { CollabTurns, parseCollabIntent } = await import('./collab-intent.js');
  git('init', '--bare', bare);
  git('remote', 'add', 'origin', bare);
  git('worktree', 'add', '-b', 'clean', path.join(dir, 'clean'));
  write(cwd, 'file', 'main');
  write(wt, 'feature.ts', 'topic');
  fs.mkdirSync(path.join(wt, 'node_modules'));
  write(wt, 'node_modules/dependency', 'local only');
  const actions: string[] = [];
  const turns = new CollabTurns(new CollabService({
    journal, scope: () => ({ registeredProjects: [dir], allowTmpdir: true }), gate, approval: () => approval,
    requestApproval: (_, plan, targets, planFingerprint, actor) => {
      actions.push(plan.action);
      const identity = actor.nlq!.identity;
      approval = {
        status: 'pending', resolved_by: 'client:' + identity, resolved_at: 0,
        task_id: 'git:' + plan.repo.repoId, action_type: 'git.' + plan.action,
        payload: JSON.stringify({ planId: plan.planId, repoId: plan.repo.repoId, identity, action: plan.action,
          targets, expiresAt: plan.expiresAt, planFingerprint })
      };
      return 'ticket-' + actions.length;
    }
  }));
  let id = 0;
  const send = (text: string, writable = true) => turns.handle({
    cwd, owner: 'owner', conversation: 'conversation', messageId: String(++id), current: () => true, writable: () => writable
  }, parseCollabIntent(text)!);
  const resume = (text: string) => {
    const cmd = text.match(/执行已审批计划 [\w-]+/)?.[0];
    expect(cmd, text).toBeTruthy();
    Object.assign(approval!, { status: 'approved', resolved_at: Date.now() });
    return send(cmd!);
  };
  const command = '将所有分支的修改合并提交推送到远端含未跟踪';
  expect(await send(command, false)).toContain('UNSUPPORTED_BY_SOURCE');
  expect(await send('合并所有分支推送到远端')).toContain('未提交文件');
  expect(actions).toEqual([]);
  const commit = await send(command);
  expect(commit).toContain('提交 2 个工作树');
  expect(commit).not.toMatch(/node_modules|clean|secondConfirmToken|ticket-/);
  expect(git('rev-list', '--count', 'HEAD')).toBe('1');
  const merge = await resume(commit);
  expect(merge).toContain('合并 topic 到 main');
  expect(fs.existsSync(path.join(cwd, 'feature.ts'))).toBe(false);
  const push = await resume(merge);
  expect(push).toContain('推送 main 到 origin');
  expect(gate.mock.calls.map(call => call[1])).toEqual(['build', 'test']);
  expect(git('ls-remote', '--heads', 'origin')).toBe('');
  expect(await resume(push)).toContain('"state": "done"');
  expect(git('ls-remote', '--heads', 'origin')).toBe(git('rev-parse', 'HEAD') + '\trefs/heads/main');
  expect(git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('feature.ts\nfile');
  expect(await send(command)).toContain('无需推送');
  expect(actions).toEqual(['commit', 'merge', 'push']);
}, 60_000);

it('stops on a predicted conflict and names the file without creating an approval', async () => {
  const { CollabTurns, parseCollabIntent } = await import('./collab-intent.js');
  topic();
  write(cwd, 'file', 'main');
  git('commit', '-am', 'main');
  const turns = new CollabTurns(service);
  const result = await turns.handle({
    cwd, owner: 'owner', conversation: 'conversation', messageId: '1', current: () => true, writable: () => true
  }, parseCollabIntent('将所有分支的修改合并提交推送到远端')!);
  expect(result).toMatch(/topic 合入 main 会冲突.*未推送.*file/);
  expect(gate).not.toHaveBeenCalled();
}, 30_000);
