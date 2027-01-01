import { GitPlanIntentSchema, type GitOperationReceipt, type GitPlanIntent, type GitCurrentBranchCommand } from '@myagent/protocol-sdk';
import type { CollabService, Principal } from './collab-service.js';
import type { Plan } from './collab-plan.js';
import { check, head } from './collab-scan.js';
import { runGit } from './exec.js';

/** Resolve a same-name destination. Never change an existing upstream implicitly. */
function currentPushIntent(cwd: string, branch: string, command: GitCurrentBranchCommand): GitPlanIntent {
  const tracking = runGit(cwd, ['for-each-ref', '--format=%(upstream:remotename)%09%(upstream:remoteref)', head(branch)]);
  const [remote, ref] = tracking.split('\t');
  check(command.remote || !tracking || remote && remote !== '.' && ref === head(branch), 'INVALID_PARAMS',
    '当前分支的上游不是远端同名分支。请明确指定要推送的分支和远端。');
  return { action: 'push', sourceBranch: branch, remote: command.remote || remote || 'origin', setUpstream: !tracking };
}

type CurrentStep = { description: string; plan?: Plan; blocked?: boolean };

/** Resolve only the next step. A push plan can never describe a future commit. */
export function nextCurrentBranch(service: CollabService, cwd: string, user: Principal,
  command: GitCurrentBranchCommand, committedSha?: string): CurrentStep {
  const tree = user.nlq?.checkout;
  check(tree, 'WORKTREE_INACCESSIBLE');
  const { branch, worktreePath } = tree;
  let description = '';
  if (command.action !== 'push' && !committedSha) {
    const intent = GitPlanIntentSchema.strict().safeParse({
      action: 'commit', targets: [{ branch, worktreePath }], includeUntracked: command.includeUntracked,
      message: command.message ?? 'chore: 更新工作区代码'
    });
    check(intent.success, 'INVALID_PARAMS', '请检查提交说明，最长 8000 个字符。');
    const plan = service.plan(cwd, intent.data, user);
    const target = plan.targets[0];
    check(target && 'files' in target, 'INVALID_PARAMS');
    const selected = target.files.filter(file => file.selected).length;
    const untracked = target.files.filter(file => !file.selected && file.group === 'untracked').length;
    const excluded = plan.excludes.length;
    const omitted = [
      untracked && `${untracked} 个未跟踪文件未选中。需要纳入时，请在指令中加“含未跟踪”。`,
      excluded && `已排除 ${excluded} 项依赖、敏感或不支持的路径。`
    ].filter(Boolean).join('\n');
    if (selected) {
      return { plan, description: [
        `已申请提交 ${branch} 的 ${selected} 项修改。提交说明为“${plan.message}”。`, omitted,
        command.action === 'commit-push' ? '提交成功后会单独申请推送。' : '本次仅提交，不推送。'
      ].filter(Boolean).join('\n') };
    }
    description = `${branch} 没有可提交的修改。${omitted}`;
    const needsReview = untracked > 0 || plan.excludes.some(file => file.kind !== 'untracked');
    if (command.action === 'commit' || needsReview) return { description, blocked: needsReview };
  }
  const intent = currentPushIntent(cwd, branch, command);
  const plan = service.plan(cwd, intent, user);
  const target = plan.targets[0];
  check(target && 'remote' in target, 'INVALID_PARAMS');
  check(!committedSha || target.localSha === committedSha, 'PLAN_STALE', '提交后分支已发生变化，请重新核对后申请推送。');
  if (target.blockReason) return { description: `${target.blockReason.code}：${target.blockReason.message}。未推送。`, blocked: true };
  const destination = `${target.remote}/${target.remoteBranch}`;
  if (target.beforeRemoteSha === target.localSha) return { description: `${description}${branch} 与 ${destination} 一致，无需推送。` };
  return { plan, description: `${description}已申请推送 ${branch} 到 ${destination}（${target.commits.length} 个提交，最新 ${target.localSha.slice(0, 12)}）。` };
}

export function currentReceipt(receipt: GitOperationReceipt) {
  const target = receipt.targets[0];
  if (receipt.state !== 'done' || !target?.afterSha) {
    if (receipt.state === 'uncertain') return '推送结果尚未确认，请核对远端后再决定是否重试。';
    const reason = target?.error;
    return `${receipt.action === 'push' ? '推送' : '提交'}未完成。${reason ? reason.code + '：' + reason.message : '请核对仓库状态。'}`;
  }
  const ref = `${target.branch}（${target.afterSha.slice(0, 12)}）`;
  const note = target.cleanupPending ? '上游跟踪配置未完成，请单独核对。' : '';
  return receipt.action === 'push' ? `已推送 ${ref}，已核对远端提交。${note}` : `已提交 ${ref}。`;
}
