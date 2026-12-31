/**
 * 跨编辑器 / 多工作树 端到端集成测试（RFC-001）。
 * 全部使用临时 Git 仓库：主工作树（Orica）+ 任务工作树 + Codex / DeepSeek 外部工作树
 * + 独立克隆 + 本地裸仓库（仅 file 协议，禁止任何真实远端）。
 */
import { it, expect, afterEach, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import Database from 'better-sqlite3';
import { GIT_APPROVAL_TTL_MS } from '@myagent/protocol-sdk';
import { migrateGitCollab } from '../db/schema/git-collab.js';
import { SqliteJournal } from './sqlite-journal.js';
import { CollabService, type Approval } from './collab-service.js';
import { remoteIdentity, type Plan } from './collab-plan.js';
import { runGit } from './exec.js';
import { digest } from './collab-scan.js';
import { identifyRepository } from './repository.js';
import { beginExecution, finalizeOperation, recordTargetResult } from './operation-journal.js';
import { repoLockKey, withGitLocks } from './lock.js';
import type { TaskBranchRow } from './task-branch-map.js';

type TargetRequest = { targetKey: string; paths?: string[] };
type CommitTarget = Extract<Plan['targets'][number], { files: unknown }>;
type MergeTarget = Extract<Plan['targets'][number], { wouldConflict: unknown }>;
type PushTarget = Extract<Plan['targets'][number], { remote: unknown }>;

let root = '';
let orica = '';
let taskWt = '';
let codex = '';
let deepseek = '';
let clone = '';
let bare = '';
let baseSha = '';
let db: Database.Database;
let journal: SqliteJournal;
let service: CollabService;
let approvals: Map<string, Approval>;
let tickets = 0;
let tasks: TaskBranchRow[] = [];
const gate = vi.fn(async (_cwd: string, _stage: string) => {});
const user = { local: true, remote: false };

const g = (cwd: string, ...args: string[]) => runGit(cwd, args);
/** planFingerprint 在类型上可选，测试中缺失即视为用例缺陷。 */
const fp = (plan: Plan): string => {
  const value = plan.planFingerprint;
  if (!value) throw new Error(`missing plan fingerprint: ${plan.planId}`);
  return value;
};
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const write = (dir: string, file: string, data: string) => {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, data);
};
const commitTarget = (plan: Plan): CommitTarget => {
  const t = plan.targets[0];
  if (!t || !('files' in t)) throw new Error('expected a commit target');
  return t as CommitTarget;
};
const mergeTarget = (plan: Plan): MergeTarget => {
  const t = plan.targets[0];
  if (!t || !('wouldConflict' in t)) throw new Error('expected a merge target');
  return t as MergeTarget;
};
const pushTarget = (plan: Plan): PushTarget => {
  const t = plan.targets[0];
  if (!t || !('remote' in t)) throw new Error('expected a push target');
  return t as PushTarget;
};

function buildService() {
  return new CollabService({
    journal,
    scope: () => ({ registeredProjects: [root], allowTmpdir: true, protectedBranches: ['main', 'master'], tasks }),
    approval: id => approvals.get(id),
    gate
  });
}

/** 绑定账户/计划指纹/目标快照的审批记录（同 RPC 层的 payload 形状）。 */
function approve(plan: Plan, targets: TargetRequest[], patch: Partial<Approval> = {}) {
  const approvalId = `git_ticket_${++tickets}`;
  approvals.set(approvalId, {
    status: 'approved',
    action_type: `git.${plan.action}`,
    task_id: `git:${plan.repo.repoId}`,
    resolved_at: Date.now(),
    resolved_by: 'client',
    payload: JSON.stringify({
      planId: plan.planId,
      planFingerprint: fp(plan),
      action: plan.action,
      repoId: plan.repo.repoId,
      targets,
      expiresAt: plan.expiresAt
    }),
    ...patch
  });
  return approvalId;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cross-editor-')));
  // 禁止读取用户/系统 Git 配置与任何网络协议，仅允许本地 file 仓库。
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'no-global-gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file');
  vi.stubEnv('GIT_TERMINAL_PROMPT', '0');

  orica = path.join(root, 'orica');
  fs.mkdirSync(orica);
  g(orica, 'init', '-b', 'main');
  g(orica, 'config', 'user.name', 'Orica Integration');
  g(orica, 'config', 'user.email', 'orica@example.invalid');
  write(orica, 'app.md', 'base\n');
  g(orica, 'add', 'app.md');
  g(orica, 'commit', '-m', 'initial');
  baseSha = g(orica, 'rev-parse', 'HEAD');

  taskWt = path.join(root, 'wt', 'orica-task');
  g(orica, 'worktree', 'add', '-b', 'myagent/task_orica', taskWt);
  codex = path.join(root, 'wt', 'codex');
  g(orica, 'worktree', 'add', '-b', 'codex/refactor', codex);
  deepseek = path.join(root, 'wt', 'deepseek');
  g(orica, 'worktree', 'add', '-b', 'deepseek/fix', deepseek);

  clone = path.join(root, 'clone-deepseek');
  g(root, 'clone', '-q', orica, clone);
  g(clone, 'config', 'user.name', 'DeepSeek Harness');
  g(clone, 'config', 'user.email', 'deepseek@example.invalid');

  bare = path.join(root, 'remote.git');
  g(root, 'init', '--bare', bare);
  g(orica, 'remote', 'add', 'origin', bare);

  tasks = [{ id: 'task_orica', status: 'completed', worktreePath: taskWt, branchName: 'myagent/task_orica', baseRef: baseSha }];
  db = new Database(':memory:');
  migrateGitCollab(db);
  journal = new SqliteJournal(db);
  approvals = new Map();
  tickets = 0;
  gate.mockClear();
  service = buildService();
});

afterEach(() => {
  db?.close();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it('discovers edits from Orica, Codex and DeepSeek worktrees and isolates independent clones', () => {
  write(orica, 'app.md', 'main edit\n');
  write(taskWt, 'task.md', 'task work\n');
  write(codex, 'app.md', 'codex edit\n');
  write(codex, 'drafts/new.md', 'untracked\n');
  write(deepseek, 'fix.md', 'fix\n');

  const s = service.status(orica, user);
  const byPath = new Map(s.worktrees.map(w => [w.worktreePath, w]));
  expect(s.worktrees).toHaveLength(4);
  expect(s.repo.repoId).toMatch(/^repo_[a-f0-9]{16}$/);
  expect(byPath.get(orica)).toMatchObject({ branch: 'main', source: 'primary', counts: { unstaged: 1, untracked: 0, conflict: 0 } });
  expect(byPath.get(taskWt)).toMatchObject({ source: 'orica_task', taskId: 'task_orica', counts: { untracked: 1 } });
  expect(byPath.get(codex)).toMatchObject({
    branch: 'codex/refactor',
    source: 'external',
    counts: { unstaged: 1, untracked: 1, conflict: 0, unpushed: null }
  });
  expect(byPath.get(deepseek)).toMatchObject({ branch: 'deepseek/fix', counts: { untracked: 1 } });
  expect(s.summary).toMatchObject({ worktrees: 4, conflicts: 0, pendingTracked: 2, inaccessible: 0 });
  expect(s.branches.find(b => b.name === 'codex/refactor')?.worktrees).toEqual([codex]);
  expect(s.branches.find(b => b.name === 'main')).toMatchObject({ protected: true, mergedInto: { main: true } });

  const cloneRepo = identifyRepository(clone, { registeredProjects: [root], allowTmpdir: true });
  expect(cloneRepo.repoId).not.toBe(s.repo.repoId);
  const cs = service.status(clone, user);
  expect(cs.repo.repoId).toBe(cloneRepo.repoId);
  expect(cs.worktrees).toHaveLength(1);
  expect(cs.branches.some(b => b.name === 'codex/refactor')).toBe(false);
  expect(cs.branches.some(b => b.name === 'main')).toBe(true);
}, 60000);

it('commits only the chosen literal path and preserves staged, untracked and sensitive files elsewhere', async () => {
  write(orica, 'app.md', 'main later\n');
  write(codex, 'app.md', 'codex edit\n');
  write(codex, 'keep.txt', 'staged before\n');
  g(codex, 'add', 'keep.txt');
  write(codex, 'new.md', 'untracked\n');
  write(codex, '.env.local', 'SECRET=1\n');

  const plan = service.plan(orica, { action: 'commit', includeUntracked: true, message: 'codex: app only', targets: [{ branch: 'codex/refactor' }] }, user);
  const t = commitTarget(plan);
  expect(t.files.map(f => f.path).sort()).toEqual(['app.md', 'keep.txt', 'new.md']);
  expect(plan.excludes.map(e => e.label)).toContain('.env.local');

  const request = { planId: plan.planId, planFingerprint: fp(plan), origin: 'desktop' as const, targets: [{ targetKey: t.targetKey, paths: ['app.md'] }] };
  const receipt = await service.execute('commit', request, user);
  expect(receipt.state).toBe('done');
  expect(g(codex, 'log', '-1', '--format=%s')).toBe('codex: app only');
  expect(g(codex, 'show', '--pretty=format:', '--name-only', 'HEAD')).toBe('app.md');

  // 未选文件与原有暂存状态受保护；敏感文件不会被带入提交。
  expect(g(codex, 'diff', '--cached', '--name-only')).toBe('keep.txt');
  expect(g(codex, 'status', '--porcelain').split('\n').sort()).toEqual(['?? .env.local', '?? new.md', 'A  keep.txt'].sort());
  expect(g(codex, 'show', '--pretty=format:', '--name-only', 'HEAD')).not.toContain('.env.local');
  expect(fs.readFileSync(path.join(codex, 'new.md'), 'utf8')).toBe('untracked\n');

  // 其它编辑器工作树与主分支保持原样。
  expect(g(orica, 'status', '--porcelain')).toBe('M app.md');
  expect(g(orica, 'rev-parse', 'HEAD')).toBe(baseSha);
  expect(g(deepseek, 'rev-parse', 'HEAD')).toBe(baseSha);
  expect(g(taskWt, 'rev-parse', 'HEAD')).toBe(baseSha);
}, 60000);

it('never commits untracked or secret files unless explicitly selected in the approved plan', async () => {
  write(codex, 'docs/a.md', 'a\n');
  write(codex, 'docs/b.md', 'b\n');
  write(codex, '.env', 'TOKEN=x\n');

  const plan = service.plan(orica, { action: 'commit', includeUntracked: true, message: 'docs: a only', targets: [{ branch: 'codex/refactor' }] }, user);
  const t = commitTarget(plan);
  expect(t.files.map(f => f.path).sort()).toEqual(['docs/a.md', 'docs/b.md']);
  expect(plan.excludes.map(e => e.label)).toContain('.env');
  expect(t.files.every(f => f.selected)).toBe(true);

  const base = { planId: plan.planId, planFingerprint: fp(plan), origin: 'desktop' as const };
  // 默认路径选择不含未跟踪文件，直接执行会被拒绝且不产生提交。
  await expect(service.execute('commit', { ...base, targets: [{ targetKey: t.targetKey }] }, user)).rejects.toMatchObject({ code: 'NOTHING_TO_COMMIT' });
  expect(g(codex, 'rev-parse', 'HEAD')).toBe(baseSha);

  const receipt = await service.execute('commit', { ...base, targets: [{ targetKey: t.targetKey, paths: ['docs/a.md'] }] }, user);
  expect(receipt.state).toBe('done');
  expect(g(codex, 'show', '--pretty=format:', '--name-only', 'HEAD')).toBe('docs/a.md');
  expect(g(codex, 'status', '--porcelain').split('\n').sort()).toEqual(['?? .env', '?? docs/b.md'].sort());
}, 60000);

it('protects a running task worktree from manual writes and commits only the isolated task branch after release', async () => {
  write(taskWt, 'task.md', 'task work\n');
  tasks = [{ id: 'task_orica', status: 'running', worktreePath: taskWt, branchName: 'myagent/task_orica', baseRef: baseSha }];
  const running = service.status(orica, user);
  expect(running.worktrees.find(w => w.worktreePath === taskWt)).toMatchObject({ source: 'orica_task', taskId: 'task_orica', busy: true });
  expect(() => service.plan(orica, { action: 'commit', message: 'task work', targets: [{ branch: 'myagent/task_orica' }] }, user)).toThrow('TARGET_BUSY');
  expect(g(taskWt, 'rev-parse', 'HEAD')).toBe(baseSha);

  tasks = [{ ...tasks[0]!, status: 'completed' }];
  const plan = service.plan(orica, { action: 'commit', includeUntracked: true, message: 'task work', targets: [{ branch: 'myagent/task_orica' }] }, user);
  const t = commitTarget(plan);
  const receipt = await service.execute('commit', { planId: plan.planId, planFingerprint: fp(plan), origin: 'desktop', targets: [{ targetKey: t.targetKey, paths: ['task.md'] }] }, user);
  expect(receipt.state).toBe('done');
  expect(g(taskWt, 'log', '-1', '--format=%s')).toBe('task work');
  expect(g(taskWt, 'show', '--pretty=format:', '--name-only', 'HEAD')).toBe('task.md');
  // 分支隔离：只推进任务分支，不污染主分支或其他编辑器分支。
  expect(g(orica, 'rev-parse', 'main')).toBe(baseSha);
  expect(g(codex, 'rev-parse', 'codex/refactor')).toBe(baseSha);
  expect(g(deepseek, 'rev-parse', 'deepseek/fix')).toBe(baseSha);
}, 60000);

it('serializes concurrent requests: lock competition yields TARGET_BUSY and duplicates replay without a second commit', async () => {
  write(codex, 'app.md', 'codex concurrent\n');
  const plan = service.plan(orica, { action: 'commit', message: 'only once', targets: [{ branch: 'codex/refactor' }] }, user);
  const t = commitTarget(plan);
  const request = { planId: plan.planId, planFingerprint: fp(plan), origin: 'desktop' as const, targets: [{ targetKey: t.targetKey }] };

  const results = await Promise.allSettled([service.execute('commit', request, user), service.execute('commit', request, user)]);
  const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<CollabService['execute']>>> => r.status === 'fulfilled');
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  expect(rejected[0]!.reason).toMatchObject({ code: 'TARGET_BUSY' });
  expect(fulfilled[0]!.value.state).toBe('done');
  const headAfterFirst = g(codex, 'rev-parse', 'HEAD');
  expect(headAfterFirst).not.toBe(baseSha);
  expect(g(codex, 'log', '-1', '--format=%s')).toBe('only once');

  // 同一请求重复提交 → 幂等回放，不重放 Git 写入。
  const replay = await service.execute('commit', request, user);
  expect(replay.replayed).toBe(true);
  expect(replay.operationId).toBe(fulfilled[0]!.value.operationId);
  expect(g(codex, 'rev-parse', 'HEAD')).toBe(headAfterFirst);
  expect(db.prepare(`SELECT COUNT(*) n FROM git_operations WHERE action='commit'`).get()).toEqual({ n: 1 });

  // 仓库锁被占用时新的操作被立即拒绝，释放后可以正常完成。
  write(codex, 'app.md', 'second edit\n');
  const plan2 = service.plan(orica, { action: 'commit', message: 'after lock release', targets: [{ branch: 'codex/refactor' }] }, user);
  const t2 = commitTarget(plan2);
  const request2 = { planId: plan2.planId, planFingerprint: fp(plan2), origin: 'desktop' as const, targets: [{ targetKey: t2.targetKey }] };
  let release!: () => void;
  const hold = withGitLocks([repoLockKey(plan2.repo.repoId)], () => new Promise<void>(resolve => { release = resolve; }));
  await expect(service.execute('commit', request2, user)).rejects.toMatchObject({ code: 'TARGET_BUSY' });
  expect(g(codex, 'rev-parse', 'HEAD')).toBe(headAfterFirst);
  release();
  await hold;
  expect((await service.execute('commit', request2, user)).state).toBe('done');
  expect(g(codex, 'log', '-1', '--format=%s')).toBe('after lock release');
}, 60000);

it('detects concurrent external modification between plan and execution without committing partial state', async () => {
  write(codex, 'app.md', 'planned content\n');
  const plan = service.plan(orica, { action: 'commit', message: 'stale check', targets: [{ branch: 'codex/refactor' }] }, user);
  const t = commitTarget(plan);
  const request = { planId: plan.planId, planFingerprint: fp(plan), origin: 'desktop' as const, targets: [{ targetKey: t.targetKey }] };

  write(codex, 'app.md', 'edited by codex while pending\n');
  await expect(service.execute('commit', request, user)).rejects.toMatchObject({ code: 'PLAN_STALE' });
  expect(g(codex, 'rev-parse', 'HEAD')).toBe(baseSha);
  expect(g(codex, 'diff', '--cached', '--name-only')).toBe('');
  expect(fs.readFileSync(path.join(codex, 'app.md'), 'utf8')).toBe('edited by codex while pending\n');
  expect(db.prepare(`SELECT COUNT(*) n FROM git_operations`).get()).toEqual({ n: 0 });

  const fresh = service.plan(orica, { action: 'commit', message: 'fresh plan', targets: [{ branch: 'codex/refactor' }] }, user);
  expect(fresh.planId).not.toBe(plan.planId);
  const ft = commitTarget(fresh);
  const receipt = await service.execute('commit', { planId: fresh.planId, planFingerprint: fp(fresh), origin: 'desktop', targets: [{ targetKey: ft.targetKey }] }, user);
  expect(receipt.state).toBe('done');
  expect(g(codex, 'log', '-1', '--format=%s')).toBe('fresh plan');
  expect(g(codex, 'show', '--pretty=format:', '--name-only', 'HEAD')).toBe('app.md');
}, 60000);

it('reports hook failures and native index locks without losing staged content or blocking other targets', async () => {
  const commonDir = path.resolve(orica, g(orica, 'rev-parse', '--git-common-dir'));
  const hooksDir = path.join(commonDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(
    path.join(hooksDir, 'pre-commit'),
    '#!/bin/sh\nif [ -f "$(git rev-parse --absolute-git-dir)/freeze" ]; then echo "frozen worktree" >&2; exit 1; fi\nexit 0\n',
    { mode: 0o755 }
  );
  const codexGitDir = g(codex, 'rev-parse', '--absolute-git-dir');
  fs.writeFileSync(path.join(codexGitDir, 'freeze'), '1');

  write(codex, 'app.md', 'codex hooked\n');
  write(deepseek, 'app.md', 'deepseek batch\n');
  const plan = service.plan(orica, { action: 'commit', message: 'batch commit', targets: [{ branch: 'codex/refactor' }, { branch: 'deepseek/fix' }] }, user);
  expect(plan.targets).toHaveLength(2);
  const codexTarget = plan.targets[0]!;
  const deepTarget = plan.targets[1]!;
  if (!('files' in codexTarget) || !('files' in deepTarget)) throw new Error('expected commit targets');
  expect(codexTarget.files.map(f => f.path)).toEqual(['app.md']);

  const receipt = await service.execute('commit', {
    planId: plan.planId,
    planFingerprint: fp(plan),
    origin: 'desktop',
    targets: plan.targets.map(t => ({ targetKey: t.targetKey }))
  }, user);
  expect(receipt.state).toBe('failed');
  expect(receipt.targets[0]).toMatchObject({ status: 'failed', error: { code: 'HOOK_FAILED' } });
  expect(receipt.targets[1]!.status).toBe('done');
  expect(g(codex, 'rev-parse', 'HEAD')).toBe(baseSha);
  expect(g(codex, 'diff', '--cached', '--name-only')).toBe('app.md');
  expect(fs.readFileSync(path.join(codex, 'app.md'), 'utf8')).toBe('codex hooked\n');
  expect(g(deepseek, 'log', '-1', '--format=%s')).toBe('batch commit');
  expect(g(orica, 'rev-parse', 'main')).toBe(baseSha);

  // Git 原生索引锁：立即报 GIT_LOCKED，不长时间占用，释放后可继续。
  fs.rmSync(path.join(codexGitDir, 'freeze'));
  fs.writeFileSync(path.join(codexGitDir, 'index.lock'), '');
  const lockedPlan = service.plan(orica, { action: 'commit', message: 'lock test', targets: [{ branch: 'codex/refactor' }] }, user);
  const lt = commitTarget(lockedPlan);
  const lockedReceipt = await service.execute('commit', {
    planId: lockedPlan.planId,
    planFingerprint: fp(lockedPlan),
    origin: 'desktop',
    targets: [{ targetKey: lt.targetKey }]
  }, user);
  expect(lockedReceipt.state).toBe('failed');
  expect(lockedReceipt.targets[0]!.error?.code).toBe('GIT_LOCKED');
  expect(g(codex, 'rev-parse', 'HEAD')).toBe(baseSha);
  expect(g(codex, 'diff', '--cached', '--name-only')).toBe('app.md');

  fs.rmSync(path.join(codexGitDir, 'index.lock'));
  const retryPlan = service.plan(orica, { action: 'commit', message: 'lock released', targets: [{ branch: 'codex/refactor' }] }, user);
  const rt = commitTarget(retryPlan);
  const ok = await service.execute('commit', {
    planId: retryPlan.planId,
    planFingerprint: fp(retryPlan),
    origin: 'desktop',
    targets: [{ targetKey: rt.targetKey }]
  }, user);
  expect(ok.state).toBe('done');
  expect(g(codex, 'log', '-1', '--format=%s')).toBe('lock released');
}, 60000);

it('pauses a conflicting merge without touching the target branch, leaving no MERGE_HEAD or gate run', async () => {
  write(codex, 'app.md', 'codex version\n');
  g(codex, 'commit', '-am', 'codex version');
  write(orica, 'app.md', 'main version\n');
  g(orica, 'commit', '-am', 'main version');
  const mainSha = g(orica, 'rev-parse', 'HEAD');

  const plan = service.plan(orica, { action: 'merge', sourceBranch: 'codex/refactor', targetBranch: 'main' }, user);
  const mt = mergeTarget(plan);
  expect(mt).toMatchObject({ wouldConflict: true, conflicts: ['app.md'], requiresSecondConfirm: true });

  const approvalId = approve(plan, [{ targetKey: mt.targetKey }]);
  const receipt = await service.execute('merge', {
    planId: plan.planId,
    planFingerprint: fp(plan),
    origin: 'desktop',
    targetKey: mt.targetKey,
    approvalId,
    confirmToken: mt.secondConfirmToken
  }, user);
  expect(receipt.state).toBe('failed');
  expect(receipt.targets[0]!.error?.code).toBe('MERGE_CONFLICT_ABORTED');
  expect(g(orica, 'rev-parse', 'main')).toBe(mainSha);
  expect(g(orica, 'rev-parse', 'HEAD')).toBe(mainSha);
  expect(g(orica, 'status', '--porcelain')).toBe('');
  expect(fs.existsSync(path.join(g(orica, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'))).toBe(false);
  expect(g(orica, 'branch', '--list', 'orica/integ/*')).toBe('');
  expect(gate).not.toHaveBeenCalled();
}, 60000);

it('requires a scoped, unexpired approval and second confirmation before merging or pushing, then delivers reachable commits', async () => {
  // 两家编辑器各自通过协同层提交，隔离在各自分支。
  write(codex, 'app.md', 'codex deliver\n');
  const cPlan = service.plan(orica, { action: 'commit', message: 'codex deliver', targets: [{ branch: 'codex/refactor' }] }, user);
  const ct = commitTarget(cPlan);
  expect((await service.execute('commit', { planId: cPlan.planId, planFingerprint: fp(cPlan), origin: 'desktop', targets: [{ targetKey: ct.targetKey }] }, user)).state).toBe('done');
  write(deepseek, 'fix.md', 'deepseek deliver\n');
  const dPlan = service.plan(orica, { action: 'commit', includeUntracked: true, message: 'deepseek deliver', targets: [{ branch: 'deepseek/fix' }] }, user);
  const dt = commitTarget(dPlan);
  expect((await service.execute('commit', { planId: dPlan.planId, planFingerprint: fp(dPlan), origin: 'desktop', targets: [{ targetKey: dt.targetKey, paths: ['fix.md'] }] }, user)).state).toBe('done');
  const codexSha = g(codex, 'rev-parse', 'codex/refactor');
  const deepSha = g(deepseek, 'rev-parse', 'deepseek/fix');

  // 合并：缺审批 / 缺二次确认 / 审批过期 / 审批指纹不符 全部阻断且不动 main。
  const mergePlan = service.plan(orica, { action: 'merge', sourceBranch: 'codex/refactor', targetBranch: 'main' }, user);
  const mt = mergeTarget(mergePlan);
  expect(mt).toMatchObject({ wouldConflict: false, targetProtected: true, requiresSecondConfirm: true });
  const mergeTargets = [{ targetKey: mt.targetKey }];
  const mergeExec = {
    planId: mergePlan.planId,
    planFingerprint: fp(mergePlan),
    origin: 'desktop' as const,
    targetKey: mt.targetKey,
    confirmToken: mt.secondConfirmToken
  };
  await expect(service.execute('merge', mergeExec, user)).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
  const goodApproval = approve(mergePlan, mergeTargets);
  await expect(service.execute('merge', { ...mergeExec, approvalId: goodApproval, confirmToken: undefined }, user)).rejects.toMatchObject({ code: 'SECOND_CONFIRM_REQUIRED' });
  const expiredApproval = approve(mergePlan, mergeTargets, { resolved_at: Date.now() - GIT_APPROVAL_TTL_MS - 1000 });
  await expect(service.execute('merge', { ...mergeExec, approvalId: expiredApproval }, user)).rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' });
  const mismatched = approve(mergePlan, mergeTargets, {
    payload: JSON.stringify({ planId: mergePlan.planId, planFingerprint: '0'.repeat(64), action: 'merge', repoId: mergePlan.repo.repoId, targets: mergeTargets, expiresAt: mergePlan.expiresAt })
  });
  await expect(service.execute('merge', { ...mergeExec, approvalId: mismatched }, user)).rejects.toMatchObject({ code: 'APPROVAL_SCOPE_MISMATCH' });
  expect(g(orica, 'rev-parse', 'main')).toBe(baseSha);
  expect(gate).not.toHaveBeenCalled();

  const merged = await service.execute('merge', { ...mergeExec, approvalId: goodApproval }, user);
  expect(merged.state).toBe('done');
  expect(merged.targets[0]!.error).toBeUndefined();
  expect(gate.mock.calls.map(call => call[1])).toEqual(['build', 'test']);
  const mainAfterCodex = g(orica, 'rev-parse', 'main');
  expect(g(orica, 'show', '-s', '--format=%P', mainAfterCodex).split(' ')).toEqual([baseSha, codexSha]);
  expect(g(orica, 'merge-base', '--is-ancestor', codexSha, 'main')).toBe('');
  expect(fs.readFileSync(path.join(orica, 'app.md'), 'utf8')).toBe('codex deliver\n');
  // 尚未批准合并的分支内容不会出现在主工作树。
  expect(fs.existsSync(path.join(orica, 'fix.md'))).toBe(false);
  expect(fs.readFileSync(path.join(deepseek, 'fix.md'), 'utf8')).toBe('deepseek deliver\n');
  expect(g(codex, 'rev-parse', 'codex/refactor')).toBe(codexSha);
  expect(g(orica, 'status', '--porcelain')).toBe('');
  expect(g(orica, 'branch', '--list', 'orica/integ/*')).toBe('');

  // 第二个编辑器分支同样按审批合并交付。
  await tick();
  const secondPlan = service.plan(orica, { action: 'merge', sourceBranch: 'deepseek/fix', targetBranch: 'main' }, user);
  const st = mergeTarget(secondPlan);
  expect(st.wouldConflict).toBe(false);
  const secondTargets = [{ targetKey: st.targetKey }];
  const secondApproval = approve(secondPlan, secondTargets);
  const second = await service.execute('merge', {
    planId: secondPlan.planId,
    planFingerprint: fp(secondPlan),
    origin: 'desktop',
    targetKey: st.targetKey,
    approvalId: secondApproval,
    confirmToken: st.secondConfirmToken
  }, user);
  expect(second.state).toBe('done');
  const mainAfterDeep = g(orica, 'rev-parse', 'main');
  expect(g(orica, 'show', '-s', '--format=%P', mainAfterDeep).split(' ')).toEqual([mainAfterCodex, deepSha]);
  expect(g(orica, 'merge-base', '--is-ancestor', deepSha, 'main')).toBe('');
  expect(g(orica, 'merge-base', '--is-ancestor', codexSha, 'main')).toBe('');
  expect(fs.readFileSync(path.join(orica, 'fix.md'), 'utf8')).toBe('deepseek deliver\n');
  expect(g(orica, 'status', '--porcelain')).toBe('');

  // 推送：未审批不动远端；缺二次确认不动远端；批准后仅推送该分支。
  const pushPlan = service.plan(orica, { action: 'push', sourceBranch: 'main' }, user);
  const pt = pushTarget(pushPlan);
  expect(pt).toMatchObject({ remote: 'origin', targetProtected: true, requiresSecondConfirm: true, createsRemoteBranch: true });
  const pushTargets = [{ targetKey: pt.targetKey }];
  const pushExec = {
    planId: pushPlan.planId,
    planFingerprint: fp(pushPlan),
    origin: 'desktop' as const,
    targetKey: pt.targetKey,
    confirmToken: pt.secondConfirmToken
  };
  await expect(service.execute('push', pushExec, user)).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
  expect(g(bare, 'for-each-ref', '--format=%(refname)')).toBe('');
  const pushApproval = approve(pushPlan, pushTargets);
  await expect(service.execute('push', { ...pushExec, approvalId: pushApproval, confirmToken: undefined }, user)).rejects.toMatchObject({ code: 'SECOND_CONFIRM_REQUIRED' });
  expect(g(bare, 'for-each-ref', '--format=%(refname)')).toBe('');

  const pushed = await service.execute('push', { ...pushExec, approvalId: pushApproval }, user);
  expect(pushed.state).toBe('done');
  expect(pushed.targets[0]).toMatchObject({ status: 'done', pushedCommits: 5 });
  expect(g(bare, 'rev-parse', 'refs/heads/main')).toBe(mainAfterDeep);
  expect(g(bare, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
  expect(g(orica, 'rev-parse', 'main')).toBe(mainAfterDeep);
  const after = service.status(orica, user);
  expect(after.branches.find(b => b.name === 'main')?.ahead).toBe(0);

  // 成功交付的提交从远端可达；独立克隆仍是不同仓库，看不到未同步的编辑器分支。
  g(clone, 'fetch', bare, 'main');
  expect(g(clone, 'rev-parse', 'FETCH_HEAD')).toBe(mainAfterDeep);
  expect(g(clone, 'merge-base', '--is-ancestor', codexSha, 'FETCH_HEAD')).toBe('');
  expect(g(clone, 'merge-base', '--is-ancestor', deepSha, 'FETCH_HEAD')).toBe('');
  g(clone, 'branch', 'clone/only');
  expect(() => service.plan(orica, { action: 'merge', sourceBranch: 'clone/only', targetBranch: 'main' }, user)).toThrow('BRANCH_NOT_FOUND');
}, 90000);

it('rejects remote drift after approval and a pre-receive rejection without moving remote or local refs', async () => {
  write(codex, 'app.md', 'codex publish\n');
  g(codex, 'commit', '-am', 'publish codex');
  const codexSha = g(codex, 'rev-parse', 'codex/refactor');
  const mainSha = g(orica, 'rev-parse', 'main');

  const driftPlan = service.plan(orica, { action: 'push', sourceBranch: 'codex/refactor' }, user);
  const dt = pushTarget(driftPlan);
  expect(dt).toMatchObject({ createsRemoteBranch: true, requiresSecondConfirm: true });
  const driftApproval = approve(driftPlan, [{ targetKey: dt.targetKey }]);
  // 审批之后远端出现别的提交（远端漂移）。
  g(orica, 'push', bare, 'main:refs/heads/codex/refactor');
  await expect(service.execute('push', {
    planId: driftPlan.planId,
    planFingerprint: fp(driftPlan),
    origin: 'desktop',
    targetKey: dt.targetKey,
    approvalId: driftApproval,
    confirmToken: dt.secondConfirmToken
  }, user)).rejects.toMatchObject({ code: 'PLAN_STALE' });
  expect(g(bare, 'rev-parse', 'codex/refactor')).toBe(mainSha);
  expect(g(bare, 'rev-parse', 'codex/refactor')).not.toBe(codexSha);
  expect(g(orica, 'rev-parse', 'codex/refactor')).toBe(codexSha);

  // 远端 pre-receive 拒绝：失败回执、远端与本地引用均不动。
  const bareHook = path.join(bare, 'hooks', 'pre-receive');
  fs.mkdirSync(path.dirname(bareHook), { recursive: true });
  fs.writeFileSync(bareHook, '#!/bin/sh\necho "policy denied" >&2\nexit 1\n', { mode: 0o755 });
  const failPlan = service.plan(orica, { action: 'push', sourceBranch: 'codex/refactor' }, user);
  const ft = pushTarget(failPlan);
  const failApproval = approve(failPlan, [{ targetKey: ft.targetKey }]);
  const failed = await service.execute('push', {
    planId: failPlan.planId,
    planFingerprint: fp(failPlan),
    origin: 'desktop',
    targetKey: ft.targetKey,
    approvalId: failApproval,
    confirmToken: ft.secondConfirmToken
  }, user);
  expect(failed.state).toBe('failed');
  expect(failed.targets[0]!.error?.code).toBe('PUSH_REJECTED_OTHER');
  expect(g(bare, 'rev-parse', 'codex/refactor')).toBe(mainSha);
  expect(g(orica, 'rev-parse', 'codex/refactor')).toBe(codexSha);

  await tick();
  fs.rmSync(bareHook);
  const retryPlan = service.plan(orica, { action: 'push', sourceBranch: 'codex/refactor' }, user);
  const rt = pushTarget(retryPlan);
  expect(retryPlan.planId).not.toBe(failPlan.planId);
  const retryApproval = approve(retryPlan, [{ targetKey: rt.targetKey }]);
  const pushed = await service.execute('push', {
    planId: retryPlan.planId,
    planFingerprint: fp(retryPlan),
    origin: 'desktop',
    targetKey: rt.targetKey,
    approvalId: retryApproval,
    confirmToken: rt.secondConfirmToken
  }, user);
  expect(pushed.state).toBe('done');
  expect(g(bare, 'rev-parse', 'codex/refactor')).toBe(codexSha);
}, 60000);

it('reconciles an uncertain push without re-pushing and never repeats an interrupted execution after restart', async () => {
  write(codex, 'app.md', 'interrupted work\n');
  const plan = service.plan(orica, { action: 'commit', message: 'interrupted work', targets: [{ branch: 'codex/refactor' }] }, user);
  const t = commitTarget(plan);
  const request = { planId: plan.planId, planFingerprint: fp(plan), origin: 'desktop' as const, targets: [{ targetKey: t.targetKey }] };
  const headBefore = g(codex, 'rev-parse', 'HEAD');

  // 模拟进程在执行记录落账后、Git 副作用前被中断（内存计划缓存随之丢失）。
  const started = beginExecution(journal, {
    planId: plan.planId,
    repoId: plan.repo.repoId,
    action: 'commit',
    planFingerprint: fp(plan),
    requestJson: JSON.stringify({ cwd: orica, selection: digest(request) }),
    origin: 'desktop'
  });
  if (started.replayed) throw new Error('unexpected replay');
  recordTargetResult(journal, started.operationId, { targetKey: t.targetKey, status: 'not_run' });

  const restarted = buildService();
  const lostPlan = service.plan(orica, { action: 'commit', message: 'lost plan', targets: [{ branch: 'codex/refactor' }] }, user);
  const lt = commitTarget(lostPlan);

  // 重启后重放同一请求：返回既有回执，不重复写入。
  const replayed = await restarted.execute('commit', request, user);
  expect(replayed).toMatchObject({ replayed: true, state: 'executing' });
  expect(replayed.operationId).toBe(started.operationId);
  expect(g(codex, 'rev-parse', 'HEAD')).toBe(headBefore);
  expect(g(codex, 'diff', '--name-only')).toBe('app.md');

  // 只存在于旧进程内存的计划不能再执行；新计划正常提交一次。
  await expect(restarted.execute('commit', {
    planId: lostPlan.planId,
    planFingerprint: fp(lostPlan),
    origin: 'desktop',
    targets: [{ targetKey: lt.targetKey }]
  }, user)).rejects.toMatchObject({ code: 'PLAN_EXPIRED' });
  expect(g(codex, 'rev-parse', 'HEAD')).toBe(headBefore);

  const fresh = restarted.plan(orica, { action: 'commit', message: 'after restart', targets: [{ branch: 'codex/refactor' }] }, user);
  const ft = commitTarget(fresh);
  const receipt = await restarted.execute('commit', {
    planId: fresh.planId,
    planFingerprint: fp(fresh),
    origin: 'desktop',
    targets: [{ targetKey: ft.targetKey }]
  }, user);
  expect(receipt.state).toBe('done');
  expect(g(codex, 'log', '-1', '--format=%s')).toBe('after restart');
  expect(g(codex, 'rev-list', '--count', `${headBefore}..HEAD`)).toBe('1');

  // 推送结果不确定（断线）：核对未落地前保持 uncertain，落地后仅落定账本、不再推送。
  const codexSha = g(codex, 'rev-parse', 'codex/refactor');
  const status = service.status(orica, user);
  const address = remoteIdentity(orica, 'origin');
  const startedPush = beginExecution(journal, {
    planId: 'plan_uncertain_push',
    repoId: status.repo.repoId,
    action: 'push',
    planFingerprint: 'fp_uncertain',
    requestJson: JSON.stringify({ cwd: orica, remote: 'origin', address, branch: 'codex/refactor', sha: codexSha, count: 1 })
  });
  if (startedPush.replayed) throw new Error('unexpected replay');
  recordTargetResult(journal, startedPush.operationId, { targetKey: 'push_target', status: 'uncertain' });
  finalizeOperation(journal, startedPush.operationId);

  const stillUncertain = await service.reconcile(startedPush.operationId, 'fp_uncertain', user);
  expect(stillUncertain.state).toBe('uncertain');
  expect(stillUncertain.targets[0]).toMatchObject({ status: 'uncertain' });
  expect(g(bare, 'for-each-ref', '--format=%(refname)')).toBe('');

  // 远端实际已收到该提交（由原推送落地）：核对只更新账本与回执。
  g(orica, 'push', 'origin', `${codexSha}:refs/heads/codex/refactor`);
  const landed = await service.reconcile(startedPush.operationId, 'fp_uncertain', user);
  expect(landed.state).toBe('done');
  expect(landed.targets[0]).toMatchObject({ status: 'done', pushedCommits: 1 });
  expect(g(bare, 'rev-parse', 'codex/refactor')).toBe(codexSha);
  expect(db.prepare(`SELECT COUNT(*) n FROM git_operations WHERE action='push'`).get()).toEqual({ n: 1 });
}, 60000);
