import type { GitPlanIntent } from './git-collab.js';

/** Host result for a Git conversation turn. Finishing a turn may only open an approval. */
export type GitTurnOutcome = 'approval' | 'executed' | 'blocked' | 'reported';

export function gitTurnOutcome(value: unknown): GitTurnOutcome | undefined {
  return value === 'approval' || value === 'executed' || value === 'blocked' || value === 'reported' ? value : undefined;
}

export interface GitCurrentBranchCommand {
  kind: 'current';
  action: 'commit' | 'push' | 'commit-push';
  includeUntracked: boolean;
  message?: string;
  remote?: 'origin';
}

// A complete, single command is required. Objects describe this checkout only.
// In particular "所有修改" is not "所有分支", and a commit never implies a merge.
const object = /^(?:(?:当前|本地|这个|本次|这次)(?:工作区|工作树|项目|分支|仓库)?的?)?(?:(?:所有|全部)的?)?(?:未提交的?)?(?:代码的?(?:修改|改动|变更|更改)?|修改(?:的代码)?|改动|变更|更改|内容)$|^当前(?:工作区|工作树|分支)$/;
const destination = /(?:到|至)?(?:远端仓库|远程仓库|远端|远程|origin)$/i;

function parseCurrentBranch(text: string): GitCurrentBranchCommand | undefined {
  const [rawBody, message] = text.split(/[:：](.*)/s);
  const body = rawBody.trim();
  if (message !== undefined && (!message.trim() || /(?:不要|禁止|先别|不(?:要再)?)(?:提交|推送|合并)/.test(message))) return;
  const includeUntracked = /(?:含|包含)未跟踪(?:文件)?$/.test(body);
  const cmd = body.replace(/(?:包含|含)未跟踪(?:文件)?$/, '').trim();
  if (cmd.length > 128) return;
  const parsed = (action: GitCurrentBranchCommand['action'], origin = false): GitCurrentBranchCommand | undefined => {
    if (action === 'push' && (message || includeUntracked)) return;
    return { kind: 'current', action, includeUntracked,
      ...(message && { message: message.trim() }), ...(origin && { remote: 'origin' as const }) };
  };
  if (/^(?:git\s+)?commit\s*(?:and|&&|&|\+|,)\s*(?:git\s+)?push(?:\s+origin)?$/i.test(cmd)) {
    return parsed('commit-push', /\sorigin$/i.test(cmd));
  }
  if (/^git\s+push(?:\s+origin)?$/i.test(cmd)) return parsed('push', /\sorigin$/i.test(cmd));
  if (/^git\s+commit$/i.test(cmd)) return parsed('commit');

  // Consume the object once, before, between or after the two verbs. This
  // accepts natural word order without treating free text as a Git argument.
  const compact = cmd.replace(/[ \t，、,]/g, '').replace(/^git(?=提交|推送)/i, '');
  // “未提交的修改” is an object. Prefer an initial verb when there is no prefix.
  const match = /^(|.*?[^未])(提交|推送)(?:一下)?(.*)$/.exec(compact);
  if (!match) return;
  const [, prefix, verb, rest] = match;
  const push = verb === '提交' && /^(.*?)(?:然后再|然后|并且|再|并|和|后)?推送(?:一下)?(.*)$/.exec(rest);
  const tail = push ? push[2] : rest;
  const to = destination.exec(tail) ?? /^(?:到|至)(?:远端仓库|远程仓库|远端|远程|origin)/i.exec(tail);
  const suffix = to ? tail.slice(0, to.index) + tail.slice(to.index + to[0].length) : tail;
  const objects = [prefix, push ? push[1] : '', suffix].filter(Boolean);
  if (objects.length > 1 || (objects.length && !object.test(objects[0].replace(/^(?:把|将)/, '')))) return;
  if (!push && !to && !objects.length && !(verb === '提交' && message)) return;
  return parsed(verb === '推送' ? 'push' : push || to ? 'commit-push' : 'commit', /origin$/i.test(to?.[0] ?? ''));
}

export interface GitIntegrationCommand {
  kind: 'integrate';
  commit: boolean;
  includeUntracked: boolean;
}

const all = '(?:所有|全部)(?:本地)?分支(?:的?(?:修改|改动|变更))?';
const actions = '(?:提交(?:并|再)?合并|合并(?:并|再)?提交)';
const pushSuffix = '(?:并|再|然后)?推送(?:到|至)?(?:远端|远程仓库|origin)?';
const withCommit = new RegExp('^(?:把|将)?(?:' + all + actions + '|' + actions + all + ')' + pushSuffix + '(含未跟踪)?$');
const mergeOnly = new RegExp('^(?:直接)?合并(?:所有|全部)(?:本地)?分支' + pushSuffix + '$');

function parseIntegration(text: string): GitIntegrationCommand | undefined {
  // Only explicit whole commands can start a sequence. Never infer an extra commit
  // from a merge-only request or treat a quoted instruction as a command.
  const command = text.replace(/[ \t，、,]+/g, '');
  const match = withCommit.exec(command);
  if (match) return { kind: 'integrate', commit: true, includeUntracked: !!match[1] };
  if (mergeOnly.test(command)) {
    return { kind: 'integrate', commit: false, includeUntracked: false };
  }
}

export type GitConversationCommand =
  | GitIntegrationCommand
  | GitCurrentBranchCommand
  | { kind: 'status' | 'clarify' | 'preview' }
  | { kind: 'request'; intent: GitPlanIntent }
  | { kind: 'execute'; planId: string };

/** Pure grammar shared by the composer and daemon. The daemon always parses the original
 * saved user message again and checks source, checkout and approval independently. */
export function parseGitConversationCommand(raw: string): GitConversationCommand | undefined {
  const text = raw.trim().replace(/[。！!]+$/, '').replace(/^(?:请帮我|请你帮我|麻烦帮我|麻烦你|麻烦|请|帮我)\s*/, '').trim();
  if (/[\r\n\0]/.test(text)) return;
  const query = text.replace(/[?？]+$/, '');
  if (/^(?:git status|现在有哪些工具改了代码|(?:扫描|查看|看下|看看|发现|列出|检查)(?:一下)?(?:全部|所有|当前)?(?:工作区|工作树|分支)?(?:的)?(?:未提交的?)?(?:修改|变更|改动|状态|代码)?|未提交修改)$/i.test(query) && /git|工具|工作区|工作树|分支|修改|变更|改动/i.test(query)) return { kind: 'status' };
  if (/[?？]/.test(text)) return;
  const resume = /^执行已审批计划\s+([\w-]{1,128})$/.exec(text);
  if (resume) return { kind: 'execute', planId: resume[1] };
  if (/^(?:生成)?(?:全部工作区的?)?统一提交计划$/.test(text)) return { kind: 'preview' };
  const integration = parseIntegration(text);
  if (integration) return integration;
  const current = parseCurrentBranch(text);
  if (current) return current;
  const merge = /^(?:把|合并)\s*([\w./-]+)\s*(?:分支)?\s*(?:合并到|合并至|合进|到|至|->)\s*([\w./-]+)$/.exec(text);
  if (merge) return { kind: 'request', intent: { action: 'merge', sourceBranch: merge[1], targetBranch: merge[2] } };
  const push = /^(?:推送|上传)(?:已批准的?结果)?\s*(?:分支)?\s*([\w./-]+)(?:\s+到\s*([\w.-]+))?$/.exec(text);
  if (push) return { kind: 'request', intent: { action: 'push', sourceBranch: push[1], remote: push[2] } };
  const commit = /^提交(?:分支)?\s*([\w./-]+(?:[,、][\w./-]+)*)(?:的修改)?(含未跟踪)?[：:]\s*(.+)$/.exec(text);
  if (commit) return { kind: 'request', intent: { action: 'commit', targetBranches: commit[1].split(/[,、]/), includeUntracked: !!commit[2], message: commit[3].trim() } };
  if (/^(?:git\s+|把|将|请)?(?:提交(?:所有|全部|当前|分支|修改|代码|更改|并|推送|$|\s)|统一提交|推送|推一下|上传分支|合并分支|合并选定|commit\b|merge\b|push\b|执行已审批计划)|^(?:把|将)?(?:所有|全部|当前)?(?:分支|工作树|工作区|未提交).*(?:提交|合并|推送)|^(?:批准|确认|同意|取消|拒绝).*(?:git|计划|提交|合并|推送)/i.test(text)) return { kind: 'clarify' };
}
