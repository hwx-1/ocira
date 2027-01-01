import { GitPlanIntentSchema, type GitPlanIntent, type GitIntegrationCommand as Integration,
  type GitCurrentBranchCommand as CurrentBranchCommand, type GitConversationCommand as CollabIntent,
  type GitTurnOutcome } from '@myagent/protocol-sdk';
import type { CollabService, Execute, Principal } from './collab-service.js';
import { nextIntegration } from './collab-sequence.js';
import { check, dependencyPath, digest, status, sensitive, type Checkout } from './collab-scan.js';
import { currentReceipt, nextCurrentBranch } from './current-branch.js';
import type { Plan } from './collab-plan.js';
import { GitCollabError } from './errors.js';

export { parseGitConversationCommand as parseCollabIntent, type GitConversationCommand as CollabIntent } from '@myagent/protocol-sdk';

export interface Turn {
  cwd: string;
  owner: string;
  conversation: string;
  messageId: string;
  taskId?: string;
  round?: number;
  taskBranch?: string;
  current(): boolean;
  writable(): boolean;
}
const guidance = '未执行。当前分支可发送“提交代码”“推送代码”或“提交并推送代码”。默认不含未跟踪文件，可加“含未跟踪”。指定分支可用“提交 main,topic：修复说明”。提交、合并和推送分别申请本机审批，聊天文本不能批准。';

type Continuation = { sequence?: Integration; branch?: string; current?: CurrentBranchCommand; checkout?: Checkout };
type Pending = Continuation & { request: Execute; action: string; expires: number; round?: number };
type GitReply = { content: string; gitOutcome: GitTurnOutcome };
const reply = (content: string, gitOutcome: GitTurnOutcome = 'reported'): GitReply => ({ content, gitOutcome });

function failure(error: unknown) {
  if (!(error instanceof GitCollabError)) return 'INTERNAL：操作失败，请重新核对仓库';
  const tips: Partial<Record<GitCollabError['code'], string>> = {
    PLAN_STALE: '分支、工作树、文件或远端已变化，请核对后重新发送原指令。',
    PLAN_EXPIRED: '当前会话没有有效的计划，请重新发送原指令。',
    APPROVAL_REQUIRED: '请先在本机审批卡批准该操作。若已拒绝，请重新申请。',
    REMOTE_NOT_FOUND: '未找到可用的远端，请核对本仓库的远端配置。',
    PROJECT_OUT_OF_SCOPE: '请先在本机登记并选中目标 Git 项目。',
    ISOLATED_REPO: '当前仓库处于隔离目录，仅可查看。',
    UNSUPPORTED_BY_SOURCE: '请在允许写入的本机项目对话中单独发起操作。',
    TARGET_BUSY: '工作树正在使用或无法完整读取，请稍后重试。'
  };
  return `${error.code}：${error.message === error.code ? tips[error.code] ?? error.message : error.message}`;
}

// The model has access only to inspect(). Tickets and second-confirm tokens stay in the daemon.
export class CollabTurns {
  private messages = new Map<string, Promise<GitReply>>();
  private pending = new Map<string, Pending>();
  constructor(private service: CollabService) {}

  /** Rewriting a round retires its capabilities. The journal and completed
   * approvals are immutable, and earlier rounds remain usable. */
  retireTaskPlans(taskId: string, fromRound: number) {
    for (const [key, item] of this.pending) {
      if (item.request.taskId !== taskId || item.round === undefined || item.round < fromRound) continue;
      this.pending.delete(key);
      this.service.expireRequest(item.request, 'turn-rewritten');
    }
  }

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
    return this.respond(turn, command).then(result => result.content);
  }

  respond(turn: Turn, command: CollabIntent) {
    check(turn.current() && turn.owner && turn.messageId, 'UNSUPPORTED_BY_SOURCE');
    const scope = digest([turn.owner, turn.conversation, turn.taskId, turn.cwd]);
    const key = digest([scope, turn.messageId]);
    const previous = this.messages.get(key);
    if (previous) return previous;
    const result = this.route(turn, command, scope).catch(error => reply(failure(error), 'blocked'));
    if (this.messages.size >= 256) this.messages.delete(this.messages.keys().next().value!);
    this.messages.set(key, result);
    return result;
  }

  private async route(turn: Turn, command: CollabIntent, scope: string): Promise<GitReply> {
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
      return reply(lines.join('\n'));
    }
    if (command.kind !== 'request' && command.kind !== 'execute' && command.kind !== 'integrate' && command.kind !== 'current') {
      return reply(JSON.stringify(this.inspect(cwd, command.kind === 'preview'), null, 2));
    }
    const current = () => turn.current() && turn.writable();
    check(current(), 'UNSUPPORTED_BY_SOURCE');
    const user = { local: true, remote: false, nlq: { identity: digest(turn.owner), conversation: scope,
      chatSessionId: taskId ? undefined : turn.conversation, current } } satisfies Principal;
    for (const [key, item] of this.pending) if (item.expires <= Date.now()) {
      this.pending.delete(key);
      this.service.expireRequest(item.request, 'plan-expired');
    }
    const bind = () => this.service.bind(cwd, user, taskId && turn.taskBranch ? { id: taskId, branch: turn.taskBranch } : undefined);
    if (command.kind === 'current') {
      const checkout = bind();
      return this.requestCurrent(turn, scope, { ...user, nlq: { ...user.nlq, checkout } }, command);
    }
    if (command.kind === 'execute') {
      const item = this.pending.get(scope + command.planId);
      check(item, 'PLAN_EXPIRED');
      check(!turn.taskBranch || item.checkout?.taskId === taskId && item.checkout?.branch === turn.taskBranch, 'PLAN_STALE');
      if (item.checkout) check(digest(bind()) === digest(item.checkout), 'PLAN_STALE');
      const actor = { ...user, nlq: { ...user.nlq, checkout: item.checkout } };
      const receipt = await this.service.execute(item.action, item.request, actor);
      const result = item.current ? currentReceipt(receipt) : JSON.stringify(receipt, null, 2);
      if (receipt.state !== 'done') return reply(result, 'blocked');
      if (receipt.replayed) return reply(result);
      if (item.action === 'push') return reply(result, 'executed');
      const sha = receipt.targets[0]?.afterSha;
      const done = item.current ? result : `${item.action} 已完成。`;
      try {
        let next: GitReply;
        if (item.current?.action === 'commit-push' && item.action === 'commit' && sha) {
          next = await this.requestCurrent(turn, scope, actor, item.current, sha);
        } else if (item.sequence) {
          next = await this.request(turn, scope, user, item.sequence, item.branch);
        } else return reply(result, 'executed');
        return reply(done + '\n' + next.content, next.gitOutcome);
      } catch (error) {
        return reply(done + '\n未推送。' + failure(error), 'blocked');
      }
    }
    check(!turn.taskBranch, 'UNSUPPORTED_BY_SOURCE', '任务工作树仅可操作当前分支。跨分支操作请在项目主对话中发起。');
    return this.request(turn, scope, user, command);
  }

  private async requestCurrent(turn: Turn, scope: string, user: Principal, command: CurrentBranchCommand, sha?: string) {
    const { plan, description, blocked } = nextCurrentBranch(this.service, turn.cwd, user, command, sha);
    if (!plan) return reply(description, blocked ? 'blocked' : 'reported');
    await this.applyForApproval(turn, scope, user, plan, { current: command, checkout: user.nlq?.checkout });
    return reply(`${description}\n请核对本机审批卡，批准后点击“发送执行命令”，也可以在本会话发送以下指令。\n\n执行已审批计划 ${plan.planId}`, 'approval');
  }

  private async request(turn: Turn, scope: string, user: Principal,
    command: Integration | { kind: 'request'; intent: GitPlanIntent }, expectedBranch?: string) {
    const { cwd } = turn;
    const sequence = command.kind === 'integrate' ? command : undefined;
    const next = sequence && nextIntegration(cwd, this.service.status(cwd, user), sequence, expectedBranch);
    if (next && !next.intent) return reply(next.description);
    const parsed = GitPlanIntentSchema.strict().safeParse(command.kind === 'request' ? command.intent : next?.intent);
    check(parsed.success, 'INVALID_PARAMS');
    const intent = parsed.data;
    if (intent.action === 'commit') check(intent.targetBranches?.length, 'INVALID_PARAMS');
    const plan = this.service.plan(cwd, intent, user);
    const { planId, planFingerprint, action, targets } = plan;
    check(planFingerprint && targets.length, 'INVALID_PARAMS');
    const first = targets[0];
    if (next) {
      const blocked = targets.find(t => t.blockReason);
      if (blocked?.blockReason) return reply(`${next.description}\n${blocked.blockReason.code}：${blocked.blockReason.message}`, 'blocked');
      if ('wouldConflict' in first && first.wouldConflict) {
        return reply(`${first.sourceBranch} 合入 ${first.targetBranch} 会冲突，已暂停，未推送。请先处理 ${first.conflicts.slice(0, 8).join('、')}`, 'blocked');
      }
      if ('remote' in first && first.beforeRemoteSha === first.localSha) return reply(`所有本地分支已合入 ${next.branch}，与 origin/${next.branch} 一致，无需推送。`);
    }
    await this.applyForApproval(turn, scope, user, plan, { sequence, branch: next?.branch });
    if (next) {
      const summary = 'files' in first
        ? `提交 ${targets.length} 个工作树的修改（${intent.includeUntracked ? '含未跟踪' : '不含未跟踪'}）\n` +
          targets.slice(0, 8).map(t => 'files' in t ? `${t.branch}：${t.files.filter(f => f.selected).length} 项` : '').join('\n')
        : 'remote' in first ? `推送 ${first.localBranch} 到 ${first.remote}（${first.commits.length} 个提交）`
        : `合并 ${first.sourceBranch} 到 ${first.targetBranch}（${first.commits.length} 个提交）`;
      return reply(`${next.description}\n已申请${summary}\n请在本机审批卡核对并批准，随后在本会话发送：执行已审批计划 ${planId}`, 'approval');
    }
    return reply(`仅申请 ${action}，未执行。请在本机审批卡核对范围及风险，批准后在本会话发送：执行已审批计划 ${planId}\n` +
      JSON.stringify({ ...plan, targets: targets.map(({ secondConfirmToken, ...safe }) => safe) }, null, 2), 'approval');
  }

  private async applyForApproval(turn: Turn, scope: string, user: Principal, plan: Plan, continuation: Continuation) {
    const { planId, planFingerprint, action, targets } = plan;
    check(planFingerprint && targets.length, 'INVALID_PARAMS');
    const base = { planId, planFingerprint, taskId: turn.taskId, origin: 'nlq' as const, confirmToken: targets[0].secondConfirmToken };
    const request: Execute = action === 'commit' ? { ...base, targets: targets.map(t => {
      check('files' in t, 'INVALID_PARAMS');
      return { targetKey: t.targetKey, paths: t.files.filter(f => f.selected).map(f => f.path) };
    }) } : { ...base, targetKey: targets[0].targetKey };
    try {
      await this.service.execute(action, request, user);
      throw new GitCollabError('INTERNAL', '缺少审批');
    } catch (error) {
      if (!(error instanceof GitCollabError && error.code === 'APPROVAL_REQUIRED' && error.approvalId)) throw error;
      this.pending.set(scope + planId, { action, request: { ...request, approvalId: error.approvalId },
        round: turn.round, expires: plan.expiresAt, ...continuation });
    }
  }
}
