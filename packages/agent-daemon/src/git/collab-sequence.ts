import type { CollabStatusResult, GitPlanIntent } from '@myagent/protocol-sdk';
import { check, dependencyPath, sensitive, status, writable } from './collab-scan.js';
import { runGit } from './exec.js';

export interface Integration {
  kind: 'integrate';
  commit: boolean;
  includeUntracked: boolean;
}

export function parseIntegration(text: string): Integration | undefined {
  // Only explicit whole commands can start a sequence. Never infer an extra commit
  // from a merge-only request or treat a quoted instruction as a command.
  const command = text.replace(/[ \t，、,]+/g, '');
  const all = '(?:所有|全部)(?:本地)?分支(?:的?(?:修改|改动|变更))?';
  const actions = '(?:提交(?:并|再)?合并|合并(?:并|再)?提交)';
  const push = '(?:并|再|然后)?推送(?:到|至)?(?:远端|远程仓库|origin)?';
  const withCommit = new RegExp('^(?:把|将)?(?:' + all + actions + '|' + actions + all + ')' + push + '(含未跟踪)?$');
  const match = withCommit.exec(command);
  if (match) return { kind: 'integrate', commit: true, includeUntracked: !!match[1] };
  if (new RegExp('^(?:直接)?合并(?:所有|全部)(?:本地)?分支' + push + '$').test(command)) {
    return { kind: 'integrate', commit: false, includeUntracked: false };
  }
}

// Determine only the next approval. A merge changes the target SHA, so later
// steps must be planned afresh after the previous operation has succeeded.
export function nextIntegration(cwd: string, s: CollabStatusResult, command: Integration, expectedBranch?: string) {
  const branch = runGit(cwd, ['branch', '--show-current']);
  check(branch === 'main' || branch === 'master', 'INVALID_PARAMS', '请在目标主分支 main 或 master 的工作树发起合并。');
  check(!expectedBranch || branch === expectedBranch, 'PLAN_STALE');
  check(!s.truncated && !s.summary.inaccessible, 'WORKTREE_INACCESSIBLE', '工作树列表不完整，已暂停合并。');
  check(!s.summary.conflicts, 'CONFLICT_PRESENT', '请先处理工作树中的冲突。');
  const dirty: string[] = [];
  const untracked: string[] = [];
  for (const tree of s.worktrees) {
    if (tree.bare) continue;
    const { staged, unstaged, untracked: count } = tree.counts;
    if (!staged && !unstaged && !count) continue;
    const rows = status(tree.worktreePath).filter(row => !dependencyPath(row));
    if (!rows.length) continue;
    writable(tree);
    check(tree.branch, 'WORKTREE_INACCESSIBLE');
    check(!rows.some(row => sensitive(row.slice(3))), 'PATH_NOT_IN_PLAN', `${tree.branch} 存在敏感路径，请先核对。未推送。`);
    if (rows.some(row => row.startsWith('??'))) untracked.push(tree.branch);
    if (command.includeUntracked || rows.some(row => !row.startsWith('??'))) dirty.push(tree.branch);
  }
  const pending = runGit(cwd, ['for-each-ref', '--no-merged=HEAD', '--format=%(refname)', 'refs/heads'])
    .split('\n').filter(ref => ref && !ref.startsWith('refs/heads/orica/integ/')).map(ref => ref.slice('refs/heads/'.length));
  const description = `目标为 ${branch} → origin/${branch}。当前有 ${pending.length} 个本地分支含未合并提交。每步单独审批。`;
  let intent: GitPlanIntent;
  if (dirty.length && command.commit && !expectedBranch) {
    intent = { action: 'commit', message: 'chore: 汇总各工作树修改', targetBranches: dirty, includeUntracked: command.includeUntracked };
  } else if (dirty.length || untracked.length) {
    const names = [...new Set([...dirty, ...untracked])].slice(0, 6).join('、');
    return { branch, description: `${description}\n${names} 尚有未提交文件，已暂停。请先核对文件，或发送“将所有分支的修改合并提交推送到远端${untracked.length ? '含未跟踪' : ''}”重新申请。` };
  } else if (pending.length) {
    intent = { action: 'merge', sourceBranch: pending[0], targetBranch: branch };
  } else {
    intent = { action: 'push', sourceBranch: branch, remote: 'origin' };
  }
  return { branch, description, intent };
}
