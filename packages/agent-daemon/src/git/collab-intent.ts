import { GitPlanIntentSchema } from '@myagent/protocol-sdk';
import type { CollabService, Execute, Principal } from './collab-service.js';
import { nextIntegration, parseIntegration, type Integration } from './collab-sequence.js';
import { check, dependencyPath, digest, status, sensitive } from './collab-scan.js';
import { GitCollabError } from './errors.js';
import { runGit } from './exec.js';

import type { GitPlanIntent } from '@myagent/protocol-sdk';

export type CollabIntent =
  | Integration
  | { kind: 'status' | 'clarify' | 'preview' }
  | { kind: 'request'; intent: GitPlanIntent }
  | { kind: 'execute'; planId: string };

// Only whole commands qualify. Branch labels are literal refs, never editor identities.
export function parseCollabIntent(raw: string): CollabIntent | undefined {
  const text = raw.trim().replace(/[。！？?]+$/, '').replace(/^(?:请帮我|请|帮我)\s*/, '');
  const resume = /^执行已审批计划\s+([\w-]{1,128})$/.exec(text);
  if (resume) return { kind: 'execute', planId: resume[1] };
  if (/^(?:git status|现在有哪些工具改了代码|(?:扫描|查看|看下|看看|发现|列出|检查)(?:一下)?(?:全部|所有|当前)?(?:工作区|工作树|分支)?(?:的)?(?:未提交的?)?(?:修改|变更|改动|状态|代码)?|未提交修改)$/i.test(text) && /git|工具|工作区|工作树|分支|修改|变更|改动/i.test(text)) return { kind: 'status' };
  if (/^(?:生成)?(?:全部工作区的?)?统一提交计划$/.test(text)) return { kind: 'preview' };
  const integration = parseIntegration(text);
  if (integration) return integration;
  const merge = /^(?:把|合并)\s*([\w./-]+)\s*(?:分支)?\s*(?:合并到|合并至|合进|到|至|->)\s*([\w./-]+)$/.exec(text);
  if (merge) return { kind: 'request', intent: { action: 'merge', sourceBranch: merge[1], targetBranch: merge[2] } };
  const push = /^(?:推送|上传)(?:已批准的?结果)?\s*(?:分支)?\s*([\w./-]+)(?:\s+到\s*([\w.-]+))?$/.exec(text);
  if (push) return { kind: 'request', intent: { action: 'push', sourceBranch: push[1], remote: push[2] } };
  const commit = /^提交(?:分支)?\s*([\w./-]+(?:[,、][\w./-]+)*|当前工作区)(?:的修改)?(含未跟踪)?[：:]\s*(.+)$/.exec(text);
  if (commit) return { kind: 'request', intent: { action: 'commit', targetBranches: commit[1] === '当前工作区' ? undefined : commit[1].split(/[,、]/), includeUntracked: !!commit[2], message: commit[3].trim() } };
  if (/^(?:git\s+|把|将|请)?(?:提交(?:所有|全部|当前|分支|修改|代码|更改|并|$|\s)|统一提交|推送|推一下|上传分支|合并分支|合并选定|commit\b|merge\b|push\b|执行已审批计划)|^(?:把|将)?(?:所有|全部|当前)?(?:分支|工作树|工作区|未提交).*(?:提交|合并|推送)|^(?:批准|确认|同意|取消|拒绝).*(?:git|计划|提交|合并|推送)/i.test(text)) return { kind: 'clarify' };
}

export interface Turn {
  cwd: string;
  owner: string;
  conversation: string;
  messageId: string;
  taskId?: string;
  current(): boolean;
  writable(): boolean;
}
const guidance = '未执行。请核对工作树、分支与动作。例：提交 main,topic：修复说明（默认不含未跟踪，可在冒号前加“含未跟踪”）。仅提交，不合并、不推送。合并 topic 到 main、推送 main 到 origin 必须分别申请审批。聊天文本不能批准。';

// The model has access only to inspect(). Tickets and second-confirm tokens stay in the daemon.
export class CollabTurns {
  private messages = new Map<string, Promise<string>>();
  private pending = new Map<string, { request: Execute; action: string; expires: number; sequence?: Integration; branch?: string }>();
  constructor(private service: CollabService) {}

  inspect(cwd: string, preview = false) {
    const local = { local: true, remote: false };
    if (preview) {
      const plan = this.service.plan(cwd, { action: 'commit', includeUntracked: false }, local);
      return { repo: plan.repo.name, targets: plan.targets, excludes: plan.excludes, notice: guidance };
    }
    const s = this.service.status(cwd, local);
    return { repo: s.repo.name, truncated: s.truncated, summary: s.summary,
      notice: '仅报告 Git 可见修改，不能据此确定编辑器来源。',
      worktrees: s.worktrees.map(w => ({ branch: w.branch, path: w.worktreePath, counts: w.counts,
        access: w.access, taskId: w.taskId, stale: w.stale,
        files: w.access === 'ok' && !w.stale && !w.bare && !w.isolated
          ? status(w.worktreePath).filter(line => !sensitive(line.slice(3))) : undefined })) };
  }

  handle(turn: Turn, command: CollabIntent) {
    check(turn.current() && turn.owner && turn.messageId, 'UNSUPPORTED_BY_SOURCE');
    const scope = digest([turn.owner, turn.conversation, turn.taskId, turn.cwd]);
    const key = digest([scope, turn.messageId]);
    const previous = this.messages.get(key);
    if (previous) return previous;
    const result = this.route(turn, command, scope).catch(error => error instanceof GitCollabError
      ? `${error.code}：${error.message}` : 'INTERNAL：操作失败，请重新核对仓库');
    if (this.messages.size >= 256) this.messages.delete(this.messages.keys().next().value!);
    this.messages.set(key, result);
    return result;
  }

  private async route(turn: Turn, command: CollabIntent, scope: string) {
    const { cwd, taskId } = turn;
    if (command.kind === 'clarify') {
      const s = this.service.status(cwd, { local: true, remote: false });
      const lines = [guidance, `${s.summary.worktrees} 个工作树，${s.summary.pendingTracked} 项已跟踪修改，${s.summary.conflicts} 项冲突。`];
      for (const w of s.worktrees) {
        if (w.access !== 'ok' || w.stale || w.bare || w.isolated || !(w.counts.staged || w.counts.unstaged || w.counts.untracked)) continue;
        const files = status(w.worktreePath).filter(row => !dependencyPath(row) && !sensitive(row.slice(3)));
        if (files.length) lines.push(`${w.branch ?? '分离 HEAD'}（${files.length} 项） ${files.slice(0, 3).map(row => row.slice(3, 103)).join('、')}`);
        if (lines.length >= 10) break;
      }
      return lines.join('\n');
    }
    if (command.kind !== 'request' && command.kind !== 'execute' && command.kind !== 'integrate') {
      return JSON.stringify(this.inspect(cwd, command.kind === 'preview'), null, 2);
    }
    const current = () => turn.current() && turn.writable();
    check(current(), 'UNSUPPORTED_BY_SOURCE');
    const user: Principal = { local: true, remote: false, nlq: { identity: digest(turn.owner), conversation: scope, current } };
    for (const [key, item] of this.pending) if (item.expires <= Date.now()) this.pending.delete(key);
    if (command.kind === 'execute') {
      const item = this.pending.get(scope + command.planId);
      check(item, 'PLAN_EXPIRED');
      const receipt = await this.service.execute(item.action, item.request, user);
      if (!item.sequence || receipt.state !== 'done' || receipt.replayed || item.action === 'push') {
        return JSON.stringify(receipt, null, 2);
      }
      const done = `${item.action} 已完成。\n`;
      try {
        return done + await this.request(turn, scope, user, item.sequence, item.branch);
      } catch (error) {
        return done + (error instanceof GitCollabError ? `${error.code}：${error.message}` : '下一步申请失败，请核对仓库。');
      }
    }
    return this.request(turn, scope, user, command);
  }

  private async request(turn: Turn, scope: string, user: Principal,
    command: Integration | { kind: 'request'; intent: GitPlanIntent }, expectedBranch?: string) {
    const { cwd, taskId } = turn;
    const sequence = command.kind === 'integrate' ? command : undefined;
    const next = sequence && nextIntegration(cwd, this.service.status(cwd, user), sequence, expectedBranch);
    if (next && !next.intent) return next.description;
    const parsed = GitPlanIntentSchema.strict().safeParse(command.kind === 'request' ? command.intent : next?.intent);
    check(parsed.success, 'INVALID_PARAMS');
    const intent = parsed.data;
    if (intent.action === 'commit' && !intent.targetBranches) {
      const s = this.service.status(cwd, user);
      const branch = runGit(cwd, ['branch', '--show-current']);
      check(branch && s.worktrees.some(w => w.branch === branch), 'WORKTREE_INACCESSIBLE');
      intent.targetBranches = [branch];
    }
    const plan = this.service.plan(cwd, intent, user);
    const { planId, planFingerprint, action, targets } = plan;
    check(planFingerprint && targets.length, 'INVALID_PARAMS');
    const first = targets[0];
    if (next) {
      const blocked = targets.find(t => t.blockReason);
      if (blocked?.blockReason) return `${next.description}\n${blocked.blockReason.code}：${blocked.blockReason.message}`;
      if ('wouldConflict' in first && first.wouldConflict) {
        return `${first.sourceBranch} 合入 ${first.targetBranch} 会冲突，已暂停，未推送。请先处理 ${first.conflicts.slice(0, 8).join('、')}`;
      }
      if ('remote' in first && first.beforeRemoteSha === first.localSha) return `所有本地分支已合入 ${next.branch}，与 origin/${next.branch} 一致，无需推送。`;
    }
    const base = { planId, planFingerprint, taskId, origin: 'nlq' as const, confirmToken: targets[0].secondConfirmToken };
    const request: Execute = action === 'commit' ? { ...base, targets: targets.map(t => {
      check('files' in t, 'INVALID_PARAMS');
      return { targetKey: t.targetKey, paths: t.files.filter(f => f.selected).map(f => f.path) };
    }) } : { ...base, targetKey: targets[0].targetKey };
    try {
      await this.service.execute(action, request, user);
      throw new GitCollabError('INTERNAL', '缺少审批');
    } catch (error) {
      if (!(error instanceof GitCollabError && error.code === 'APPROVAL_REQUIRED' && error.approvalId)) throw error;
      this.pending.set(scope + planId, { action, request: { ...request, approvalId: error.approvalId }, expires: plan.expiresAt, sequence, branch: next?.branch });
    }
    if (next) {
      const summary = 'files' in first
        ? `提交 ${targets.length} 个工作树的修改（${intent.includeUntracked ? '含未跟踪' : '不含未跟踪'}）\n` +
          targets.slice(0, 8).map(t => 'files' in t ? `${t.branch}：${t.files.filter(f => f.selected).length} 项` : '').join('\n')
        : 'remote' in first ? `推送 ${first.localBranch} 到 ${first.remote}（${first.commits.length} 个提交）`
        : `合并 ${first.sourceBranch} 到 ${first.targetBranch}（${first.commits.length} 个提交）`;
      return `${next.description}\n已申请${summary}\n请在本机审批卡核对并批准，随后在本会话发送：执行已审批计划 ${planId}`;
    }
    return `仅申请 ${action}，未执行。请在本机审批卡核对范围及风险，批准后在本会话发送：执行已审批计划 ${planId}\n` +
      JSON.stringify({ ...plan, targets: targets.map(({ secondConfirmToken, ...safe }) => safe) }, null, 2);
  }
}
