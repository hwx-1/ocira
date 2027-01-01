import { it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCollabIntent } from './collab-intent.js';
import { runGit } from './exec.js';
import type { RpcContext } from '../transport/rpc/context.js';

it.each(['扫描全部工作区','查看未提交修改','现在有哪些工具改了代码'])('reads %s', text => {
  expect(parseCollabIntent(text)).toEqual({ kind: 'status' });
});
it.each(['提交所有分支修改的代码','提交并推送','推送已批准结果','批准 Git 计划','合并选定分支'])('requires scope for %s', text => {
  expect(parseCollabIntent(text)).toEqual({ kind: 'clarify' });
});
it('keeps actions separate', () => {
  expect(parseCollabIntent('生成统一提交计划')).toEqual({kind:'preview'});
  expect(parseCollabIntent('提交 main,topic：修复')).toMatchObject({ intent: { action: 'commit', targetBranches:['main','topic'], includeUntracked:false } });
  expect(parseCollabIntent('合并 topic 到 main')).toMatchObject({ intent:{ action:'merge', sourceBranch:'topic', targetBranch:'main' } });
  expect(parseCollabIntent('推送 main 到 origin')).toMatchObject({ intent:{ action:'push', sourceBranch:'main', remote:'origin' } });
  expect(parseCollabIntent('开始吧')).toBeUndefined();
});

it('uses desktop-only approval RPC, binds identity and snapshot, and deduplicates messages', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nlq-')));
  const cwd = path.join(home,'repo'); fs.mkdirSync(cwd);
  vi.stubEnv('MYAGENT_HOME',home); vi.stubEnv('DAEMON_DB_PATH',path.join(home,'db'));
  vi.stubEnv('GIT_CONFIG_GLOBAL',path.join(home,'none')); vi.stubEnv('GIT_CONFIG_NOSYSTEM','1');
  const git = (...args:string[]) => runGit(cwd,args);
  const write = (value:string) => fs.writeFileSync(path.join(cwd,'file'),value);
  const { daemonDb } = await import('../db/sqlite.js');
  try {
    const { engineSettings } = await import('../system/settings.js');
    const settings = engineSettings.get();
    const fixture = {...settings,git:{...settings.git,allowTmpdir:true}}; vi.spyOn(engineSettings,"get").mockReturnValue(fixture);
    const { createTestRuntime } = await import('../testing/daemon-runtime.js');
    const { namedAgentOwner } = await import('../transport/named-agent-runtime.js');
    const runtime = createTestRuntime({isStdio:()=>true,agentOwner:namedAgentOwner});
    git('init','-b','main');git('config','user.email','test@example.invalid');git('config','user.name','Test');
    write('a');git('add','file');git('commit','-m','base');write('b');
    const external = path.join(home,'external'); git('worktree','add','-b','topic',external);
    fs.writeFileSync(path.join(external,'external.txt'),'edit');
    daemonDb.addProject(cwd,'project');
    const accepted = vi.fn();
    await runtime.routes.get('chat.send')!({method:'chat.send',stdio:true,remote:false,clientOwner:namedAgentOwner,ws:{},reply:accepted,params:{projectPath:cwd,
      messages:[{role:'user',content:'扫描全部工作区'}]}} as unknown as RpcContext);
    const sessionId = accepted.mock.calls[0][0].sessionId;
    expect(daemonDb.getChatMessages(sessionId,2).at(-1)?.content).toContain('external.txt');
    const owner = namedAgentOwner();
    let n = 0;
    const send = (text:string, messageId=String(++n), actor=owner) => runtime.collab.handle({
      cwd, owner:actor, conversation:'session', messageId, current:()=>true, writable:()=>true
    },parseCollabIntent(text)!);
    const resolve = async (approvalId:string, approved:boolean, actor=owner, method='approval.resolve') => {
      const reply = vi.fn();
      await runtime.routes.get(method)!({params:{approvalId,approved},stdio:true,localClient:true,remote:false,
        clientOwner:()=>actor,reply} as unknown as RpcContext);
      return reply.mock.calls[0][0];
    };
    expect(await send('提交所有分支修改')).toContain('external.txt');
    expect(daemonDb.listPendingApprovals()).toHaveLength(0);
    async function ask() {
      const id = String(++n);
      const [a,b] = await Promise.all([send('提交 main：说明',id),send('提交 main：说明',id)]);
      expect(a).toBe(b);expect(a).toContain('仅申请 commit');
      const pending = daemonDb.listPendingApprovals();expect(pending).toHaveLength(1);
      return { ticket:pending[0].approvalId, execute:`执行已审批计划 ${JSON.parse(a.slice(a.indexOf('{'))).planId}` };
    }
    const first = await ask();
    await expect(resolve(first.ticket,true,'other')).rejects.toThrow();
    expect(await send(first.execute)).toContain('APPROVAL_REQUIRED');
    await resolve(first.ticket,false);
    expect(await send(first.execute)).toContain('APPROVAL_REQUIRED');
    const second = await ask();
    expect(await resolve(second.ticket,false,owner,'git.approvalCancel')).toEqual({cancelled:true});
    expect(await send(second.execute)).toContain('APPROVAL_REQUIRED');
    const third = await ask();await resolve(third.ticket,true);
    expect(await send(third.execute,undefined,'other')).toContain('PLAN_EXPIRED');
    write('c');expect(await send(third.execute)).toContain('PLAN_STALE');
    const fourth = await ask();await resolve(fourth.ticket,true);
    const now = vi.spyOn(Date,'now').mockReturnValue(Date.now()+310000);
    expect(await send(fourth.execute)).toContain('APPROVAL_EXPIRED');now.mockRestore();
    expect(git('rev-list','--count','HEAD')).toBe('1');
    const final = await ask();await resolve(final.ticket,true);
    const result = await send(final.execute,'final');expect(result).toContain('"state": "done"');
    expect(await send(final.execute,'final')).toBe(result);
    expect(git('rev-list','--count','HEAD')).toBe('2');
    expect(git('rev-list','--count','topic')).toBe('1');
  } finally {
    daemonDb.db.close(); vi.restoreAllMocks(); vi.unstubAllEnvs();fs.rmSync(home,{recursive:true,force:true});
  }
},60000);

it.each(['将所有分支的修改合并提交推送到远端', '请把全部分支提交、合并并推送至远端。', '提交并合并所有分支再推送到 origin'])('plans the full instruction %s', text => {
  expect(parseCollabIntent(text)).toEqual({ kind: 'integrate', commit: true, includeUntracked: false });
});
it('does not infer a commit, approval or push from incomplete or negated text', () => {
  expect(parseCollabIntent('直接合并所有分支推送到远端')).toEqual({ kind: 'integrate', commit: false, includeUntracked: false });
  for (const text of ['将所有分支合并提交，不推送', '确认将所有分支合并提交推送到远端', '将所有分支合并提交推送到远端可以吗', '将所有分支合并提交推送到其它仓库']) {
    expect(parseCollabIntent(text)?.kind).not.toBe('integrate');
  }
});
