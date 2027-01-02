import { commandToolStatus, type CommandOutcome } from "../terminal/command-outcome.js";
import { createHash } from "node:crypto";
import type { ToolLedgerEntry } from "./dependency-handoff.js";
import { hasLiteralBoundaries, normalizeShellLineContinuations, unwrapVerifiedPipeline } from "../terminal/validation-command.js";
import { FRESH_SESSION, singleTerminalCommand } from "../intent/terminal-request.js";

/** Command execution is separate from code acceptance. Never store argv, the
 * environment, URLs, or raw stdout in the handoff, summary or checkpoint. */
export interface TerminalObservation {
  key: string;
  exitCode?: number;
  issue?: "authorization" | "permission" | "unavailable" | "timeout" | "network" | "rejected" | "scope" | "interrupted";
  httpStatus?: 401 | 403;
  missingAuthorization?: boolean;
  attempted?: string;
  shellRetry?: boolean;
  sandboxDenied?: true;
  escalationRetry?: true;
  // Only unmasked foreground commands or correlated, settled jobs can attest execution.
  commands: string[];
  versions: string[];
  versionProbe?: boolean;
  nodeVersionProbe?: "interactive" | "login";
}

const digest = (value: string) => createHash("sha256").update(value.trim()).digest("hex");
// Host-only join key. Do not add job IDs, argv or log text to serialized handoffs.
const jobs = new WeakMap<TerminalObservation, { id: string; commandDigest: string }>();
const nativeLaunches = new WeakMap<TerminalObservation, string>();
// Used only to select evidence for an unspecified target, never to grant tools.
const diagnostics = new WeakSet<TerminalObservation>();
const targets = new WeakMap<TerminalObservation, readonly string[]>();
// Only a plain numeric Node result, never arbitrary stdout or a path. Keep it
// local to this observation so a persisted or replayed marker cannot supply it.
const nodeVersions = new WeakMap<TerminalObservation, string>();
export const observedNodeVersion = (observation: TerminalObservation) => nodeVersions.get(observation);
export function trackedTerminalJob(observation: TerminalObservation) {
  const job = jobs.get(observation);
  return job && { id: job.id, matches: (command: string) => digest(command) === job.commandDigest };
}
export const commandKey = (value: string) => digest(value.replace(/\s+/gu, " "));

/** For a requested Tauri launch only. A literal toolchain setup can precede
 * the action, but no other command may supply the final exit status. This is
 * evidence matching, never a way to authorize an additional command. */
export function nativeLaunchCommand(proposal: string) {
  const raw = proposal.trim();
  const shell = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-(?:li?|il?)?c\s+(['"])([^\r\n]+)\1$/u.exec(raw);
  if (shell && shell[2].includes(shell[1])) return;
  const parts = (shell?.[2] ?? raw).split(/&&|;|\r?\n/u).map(s => s.trim());
  const assignment = /^(?:[A-Z_][A-Z0-9_]*=(?:"[~$\w./:+-]+"|'[~$\w./:+-]+'|[~$\w./:+-]+)(?:[ \t]+|$))+/u;
  const action = parts.pop()!.replace(assignment, "");
  if (parts.some(part => !/^(?:source|\.|cd)[ \t]+(?:[~$\w./+-]+|"[~$\w./ +-]+"|'[~$\w./ +-]+')$/u.test(part)
      && !/^(?:source|\.)[ \t]+(["']?)[\w~$./-]+\/nvm\.sh\1\s+>\/dev\/null(?:\s+2>&1)?$/u.test(part)
      && !/^nvm use (?:v?\d+(?:\.\d+){0,2}|default)(?:\s+>\/dev\/null(?:\s+2>&1)?)?$/u.test(part)
      && (!part || part.replace(/^export[ \t]+/u, "").replace(assignment, "")))) return;
  const launch = /^((?:pnpm|npm|yarn|bun)(?:[ \t]+run)?[ \t]+(?:desktop:dev|tauri[ \t]+dev))(?:[ \t]+--(?:no-watch|release))*$/u.exec(action);
  return launch?.[1].replace(/[ \t]+/gu, " ");
}

// A bound invocation is matched by identity regardless of what other commands
// ran. For open-ended setup tasks, a lookup cannot replace the actual action.
function isDiagnostic(command: string) {
  return /^(?:(?:ls|which|whereis|type|grep|egrep|fgrep|rg|head|tail|wc|echo|printf|uname|find|ps|pgrep|lsof|cat|stat|pwd|printenv|diff|sleep|true|test|osascript|lsappinfo)\b|git\s+(?:status|diff|log|show|rev-parse)\b|\S+\s+(?:list|get|help)\b)/u.test(command.trim());
}

const versions = (text: string) => [...new Set(Array.from(text.matchAll(/\bv?(\d{1,4}\.\d{1,4}\.\d{1,5})\b/gu),
  match => digest(match[1])))].slice(0, 12);
const wrapper = /^(?:\/[\w./-]+\/)?(?:zsh|bash|sh|ksh|fish)\s+-[a-z]*c[a-z]*\s+(['"])([^\r\n]*)\1$/u;
const trivial = /^(?:[^ ]*\/)?(?:echo|printf|true|false|:|exit|return|cd|pwd|sleep|export|source|eval|alias|set|env|exec|bash|zsh|sh|ksh|fish|powershell|pwsh|cmd|\.)(?:\s|$)/iu;

/** An exit of 127 can also come from inside an already-running script. Only
 * offer a retry when the shell itself could not resolve the requested name.
 * A single literal invocation can be quoted without shell interpolation. */
export function interactiveRetry(command: string, result: { exitCode?: number; output?: string; status?: string }) {
  if (result?.exitCode !== 127 || result.status === "rejected" || typeof result.output !== "string" ||
      !/^[a-z_][\w.+-]*(?:[ \t]+[\w./:@=+-]+)*$/iu.test(command)) return;
  const failure = /^(?:\/(?:usr\/)?bin\/)?(zsh|bash):\s*(?:(?:line )?\d+:\s*)?(?:command not found: ([\w.+-]+)|([\w.+-]+): command not found)$/u
    .exec(result.output.trim());
  if (!failure || (failure[2] ?? failure[3]) !== command.split(/\s/u)[0]) return;
  return failure[1] + " -lic '" + command + "'";
}

function observedInvocations(command: string, outputVersions: string[], evidenceOnly = false) {
  const raw = evidenceOnly ? normalizeShellLineContinuations(command) : command.trim();
  const nested = wrapper.exec(raw);
  const line = (nested?.[2] ?? raw).trim();
  if (!hasLiteralBoundaries(line)) return [];
  let body = line.replace(/\s+2>&1$/u, "");
  if (evidenceOnly) {
    // Plain redirection preserves the command's exit status. A pipeline
    // requires explicit pipefail and a passive output consumer. This grammar
    // is never used to authorize a user-bound single invocation.
    body = unwrapVerifiedPipeline(body);
    body = body.replace(/(?:[ \t]+(?:2>&1|[12]?>{1,2}[ \t]*[\w./-]+))+(?=\s*&&|$)/gu, "");
    // Literal setup statements may precede the action. Never drop a suffix.
    body = body.replace(/^(?:(?:(?:export\s+)?[A-Za-z_]\w*=["'~$\w./:+-]+|(?:source|\.|cd)\s+["'~$\w./+-]+|(?:ls|echo|pwd)(?:\s+[\w./-]+)*)[ \t]*(?:&&|;|\r?\n)\s*)+/u, "");
  }
  if (/[\r\n|<>\\\x60]|\$\(|(?<!&)&(?!&)/u.test(body)) return [];
  // A list separated by ';' normally only reports its final exit. A login-shell
  // version probe may also print paths/aliases. Require actual version output.
  if (body.includes(";") && (!nested || !outputVersions.length || !/(?:^|\s)(?:-v|--version)(?:;|\s|$)/u.test(body))) return [];
  const commands: string[] = [];
  for (const raw of body.split(/&&|;/u)) {
    const part = raw.trim().replace(/^(?:[a-z_]\w*=[\w./:-]+\s+)+/iu, "");
    if (/^(?:cd|source|\.)\s+[^;&]+$/u.test(part) && !body.includes(";")) continue;
    if (!part || trivial.test(part) || /(?:^|\s)(?:--help|--dry-run|-h)(?:\s|$)/u.test(part)) return [];
    if (body.includes(";") && !/(?:^|\s)(?:-v|--version)(?:\s|$)/u.test(part)) continue;
    commands.push(part);
  }
  return commands.slice(0, 12);
}

export function observeTerminal(command: string, outcome: CommandOutcome,
    result: Record<string, unknown> | undefined, trackedJobId?: string): TerminalObservation {
  const status = commandToolStatus(outcome);
  const { exitCode, reason } = outcome;
  const raw = result?.output ?? (trackedJobId ? result?.logTail ?? result?.content : undefined);
  const output = typeof raw === "string" ? raw.slice(-16_384) : "";
  // Paths and aliases can mention the requested version even if the runtime
  // above them reported a different one or did not start at all.
  const versionLine = output.replace(/\x1b\[[0-9;]*m/gu, "").split(/\r?\n/u).find(line =>
    /^\s*(?:[a-z][\w.-]*[ :]+){0,5}v?\d{1,4}\.\d{1,4}\.\d{1,5}\b/iu.test(line));
  const seen = versionLine ? versions(versionLine).slice(0, 1) : [];
  const launch = nativeLaunchCommand(command);
  const invocations = observedInvocations(command, seen, true);
  const actions = invocations.map(commandKey);
  const commands = status === "ok" && exitCode === 0 ? actions : [];
  const attempted = status === "error" || status === "rejected" ? actions : [];
  const code = /(?:\bHTTP(?:\/\d+(?:\.\d+)?)?\s+|\bstatus(?: code)?[ =:]+|\bERR_[A-Z_]+_|\bE)(40[13])(?:[_\s:]|$)/imu.exec(output)?.[1];
  const missingAuthorization = /no authorization header|missing authorization header/iu.test(output);
  const issue = status === "rejected" ? result?.code === "COMMAND_SCOPE" ? "scope" : "rejected" :
    status === "pending" || status === "ok" && (commands.length > 0 || !/[;|<>\n]/u.test(command)) ? undefined :
    reason === "command_not_found" ? "unavailable" : reason === "permission_denied" ? "permission" :
    reason === "timeout" ? "timeout" : reason === "cancelled" || reason === "killed" ? "interrupted" :
    code || missingAuthorization || /(?:\b(?:Unauthorized|Forbidden)\b|authentication (?:failed|required)|credentials? (?:missing|required)|not logged in)/iu.test(output) ? "authorization" :
    /timed? ?out|超时|ETIMEDOUT/iu.test(output) ? "timeout" :
    /\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH)\b/u.test(output) ? "network" :
    exitCode === -1 || status === "error" && exitCode === undefined ? "interrupted" : undefined;
  const job = trackedJobId ?? (status === "pending" && typeof result?.jobId === "string" ? result.jobId : undefined);
  const versionProbe = /(?:^|\s)(?:-v|--?version|version|current)(?=$|\s|['";])/iu.test(command);
  const nodeVersionProbe = nodeVersionQuery(command);
  const observation: TerminalObservation = { key: digest(job ? "job\0" + job : command), exitCode, commands, versions: seen,
    ...(attempted.length === 1 && { attempted: attempted[0] }),
    ...(issue === "unavailable" && result?.shellRetry === true && { shellRetry: true }),
    ...(result?.sandboxDenied === true && { sandboxDenied: true as const }),
    ...(result?.escalationRetry === true && { escalationRetry: true as const }),
    ...(versionProbe && { versionProbe: true }), ...(nodeVersionProbe && { nodeVersionProbe }), ...(issue && { issue }),
    ...(issue === "authorization" && code && { httpStatus: code === "401" ? 401 : 403 }),
    ...(issue === "authorization" && missingAuthorization && { missingAuthorization: true }) };
  if (job) jobs.set(observation, { id: job, commandDigest: digest(command) });
  if (launch) nativeLaunches.set(observation, launch);
  targets.set(observation, actions);
  if (invocations.length ? invocations.every(isDiagnostic) : isDiagnostic(command)) diagnostics.add(observation);
  if (nodeVersionProbe && !job && !issue && commands.length === 1 && typeof raw === "string" && raw.length < 128) {
    const value = raw.replace(/\x1b\[[0-9;]*m/gu, "").trim();
    if (/^v\d{1,4}\.\d{1,4}\.\d{1,5}$/u.test(value)) nodeVersions.set(observation, value);
  }
  return observation;
}

export function authenticationDetail(observation: TerminalObservation) {
  return [observation.httpStatus && "HTTP " + observation.httpStatus,
    observation.missingAuthorization && "请求未携带认证头"].filter(Boolean).join("，");
}

export const operationProblems = {
  scope: "提议的命令与本步骤要求不符，未执行。请单独运行指定命令，保留实际退出码",
  rejected: "终端命令未获执行授权，未运行。请核对任务权限与审批策略",
  unavailable: "执行环境中找不到命令（退出码 127），请核对可执行文件和当前 shell 的 PATH",
  permission: "执行环境拒绝访问，请核对路径和执行权限",
  sandbox: "命令被系统沙箱拦截（超出当前沙箱边界）。可在工作区内调整方案，或对单条命令申请本机脱沙箱审批后重试",
  authorization: "目标服务拒绝认证或访问，请在本机核对登录状态、凭据配置及访问权限",
  timeout: "命令执行超时，尚未确认操作结果",
  network: "无法连接到目标服务，请核对网络或服务状态",
  interrupted: "命令未正常结束，结果尚未确认",
  pending: "后台命令尚未结束或缺少退出码",
  unknown: "尚无与目标匹配的命令结果",
  mismatch: "实测输出未包含要求的版本",
  failed: "实际检查结果未满足验收条件",
  unconfirmed: "验证步骤未确认检查结果"
} as const;

export function latestTerminals(entries: readonly ToolLedgerEntry[]) {
  const byCommand = new Map<string, ToolLedgerEntry & { terminal: TerminalObservation }>();
  for (const entry of entries) {
    if (!entry.terminal) continue;
    byCommand.delete(entry.terminal.key);
    byCommand.set(entry.terminal.key, { ...entry, terminal: entry.terminal });
  }
  // A rejected compound proposal is not an execution attempt. If the actual
  // command ran in the same batch, only its own receipt determines the result.
  const receipts = [...byCommand.values()];
  const attempts = receipts.filter(entry => entry.terminal.issue !== "scope");
  return attempts.length ? attempts : receipts;
}

export function describeTerminalIssue(entry: ToolLedgerEntry) {
  const result = entry.terminal;
  if (result?.sandboxDenied) return operationProblems.sandbox;
  if (result?.issue) return operationProblems[result.issue];
  if (entry.status === "pending") return operationProblems.pending;
  if (result?.exitCode !== undefined && result.exitCode !== 0) return "命令执行失败（退出码 " + result.exitCode + "）";
}

/** Select the target before inspecting status. A successful command cannot
 * stand in for a different target and unrelated failures cannot veto it. */
export function matchesOperationTarget(terminal: TerminalObservation, command: string) {
  const native = nativeLaunchCommand(command);
  return native ? nativeLaunches.get(terminal) === native :
    terminal.key === digest(command) || jobs.get(terminal)?.commandDigest === digest(command) ||
    (targets.get(terminal) ?? terminal.commands).includes(commandKey(command));
}

export function operationReceipts(entries: readonly ToolLedgerEntry[], command?: string) {
  const terminals = latestTerminals(entries);
  if (command) {
    // A login shell, redirection or background job can change the transport
    // key without changing the goal. Completed predecessors are history for
    // both verdicts and follow-up questions. Live jobs still own their exits.
    const matches = terminals.filter(({ terminal }) => matchesOperationTarget(terminal, command));
    return matches.filter((entry, index) => entry.status === "pending" || index === matches.length - 1);
  }
  const actions = terminals.filter(({ terminal }) => !diagnostics.has(terminal));
  return actions.length ? actions : terminals;
}

export function requestedCommandSettled(entries: readonly ToolLedgerEntry[], command: string) {
  const targets = operationReceipts(entries, command);
  const last = targets.at(-1);
  return !!last && !targets.some(t => t.status === "pending") && !last.terminal.shellRetry &&
    !last.terminal.escalationRetry && last.terminal.issue !== "scope";
}

/** Compare a simple user command to a proposal. Initialization and a shell
 * wrapper are supported, but the actual action must have its own exit code. */
export function matchesRequestedCommand(proposal: string, command: string) {
  if (proposal.trim() === command) return true;
  const actions = observedInvocations(proposal, []).map(commandKey);
  return actions.length === 1 && actions[0] === commandKey(command);
}

/** Match literal invocations even inside a shell wrapper or a batch. This is
 * a duplicate guard, independent of sandbox and approval enforcement. */
export function repeatsOperation(proposal: string, completed: ReadonlySet<string>) {
  if (!completed.size) return false;
  const body = wrapper.exec(proposal.trim())?.[2] ?? proposal;
  return body.split(/[;&|()<>\r\n]+/u).some(part => {
    const literal = part.replace(/['"]/gu, "").trim()
      .replace(/^(?:[a-z_]\w*=[\w./:-]+\s+)+/iu, "");
    return !!literal && completed.has(commandKey(literal));
  });
}

export function sessionVersionTarget(instruction: string) {
  if (!FRESH_SESSION.test(instruction) || /(?:以及|同时|然后|并(?:检查|验证|确认|运行|执行)|\band\b)/iu.test(instruction)) return;
  const required = versions(instruction);
  if (required.length === 1) return required[0];
}

function nodeVersionQuery(proposal: string) {
  const command = proposal.trim();
  const nested = wrapper.exec(command);
  const body = (nested?.[2] ?? command).trim();
  if (!/^node[ \t]+(?:-v|--version)$/u.test(body)) return;
  return nested && /\s-[a-z]*i[a-z]*\s/u.test(command) ? "interactive" as const : "login" as const;
}

export function nodeSessionMode(instruction: string) {
  if (!FRESH_SESSION.test(instruction) || !/\bnode(?:\.js)?\b|\bnvm\s+alias\s+default\b/iu.test(instruction)) return;
  if (/非交互|non[- ]?interactive/iu.test(instruction)) return "login";
  if (/交互|新(?:的|开)?终端|\binteractive\b|\b(?:new|fresh) terminal\b/iu.test(instruction)) return "interactive";
  return "either";
}

/** The dedicated fresh-session check must observe the default environment.
 * Inline PATH overrides and extra shell commands would invalidate that check. */
export function independentVersionQuery(proposal: string, instruction = "", setupScript?: string) {
  const expected = nodeSessionMode(instruction) ||
    (setupScript && nodeVersionQuery(proposal) ? nodeSessionMode(instruction + " Node") : undefined);
  if (expected) {
    const actual = nodeVersionQuery(proposal);
    return !!actual && (expected === "either" || actual === expected);
  }
  const command = proposal.trim();
  const body = (wrapper.exec(command)?.[2] ?? command).trim();
  // A setup script is not necessarily a CLI. Supplying --version to a script
  // which ignores arguments could apply the change a second time.
  if (setupScript && body.split(/\s/u, 1)[0].split("/").at(-1) === setupScript.split("/").at(-1)) return false;
  return !trivial.test(body) && /^[\w./+-]+[ \t]+(?:-v|--?version|version|current)$/iu.test(body);
}

/** A measured mismatch is conclusive too. Later permission errors on optional
 * probes must not hide it. Compound goals still require independent checks. */
export function sessionVersionResult(entries: readonly ToolLedgerEntry[], instruction: string) {
  const required = sessionVersionTarget(instruction);
  if (!required) return;
  const terminals = latestTerminals(entries);
  if (terminals.some(t => t.status === "pending")) return;
  const mode = nodeSessionMode(instruction);
  const probe = terminals.filter(t => t.terminal.versionProbe && t.terminal.commands.length &&
    (!mode || t.terminal.nodeVersionProbe && (mode === "either" || mode === t.terminal.nodeVersionProbe))).at(-1);
  if (probe?.status !== "ok" || !probe.terminal.versions.length) return;
  return probe.terminal.versions.includes(required) ? "match" : "mismatch";
}

/** Evidence for the latest matching attempt decides the outcome. A native
 * readiness observation proves launch only. It never attests a test exit. */
export function evaluateOperation(entries: readonly ToolLedgerEntry[], instruction: string,
  marker?: "VERIFY_PASSED" | "VERIFY_FAILED", command = singleTerminalCommand(instruction), nativeReady?: TerminalObservation) {
  const all = latestTerminals(entries);
  const mode = nodeSessionMode(instruction);
  const required = versions(instruction);
  const needsVersion = /(?:版本|\bversion\b| -v\b)/iu.test(instruction) || required.length > 0 && FRESH_SESSION.test(instruction);
  let candidates = operationReceipts(entries, command);
  if (!command && needsVersion) {
    candidates = all.filter(t => t.terminal.versionProbe &&
      (!mode || t.terminal.nodeVersionProbe && (mode === "either" || mode === t.terminal.nodeVersionProbe)));
    // An optional probe denied before execution cannot contradict a measurement.
    if (candidates.some(t => t.status !== "rejected")) candidates = candidates.filter(t => t.status !== "rejected");
  }
  const last = candidates.at(-1);
  if (!last) {
    // Unrelated failures cannot explain why a requested command is absent.
    const issue = [...all].reverse().find(e => e.terminal.issue && (!command || e.terminal.issue === "scope"));
    return issue ? describeTerminalIssue(issue) : operationProblems.unknown;
  }
  const launched = !!command && !!nativeLaunchCommand(command) && last.terminal === nativeReady &&
    last.status === "pending" && !!trackedTerminalJob(last.terminal);
  if (candidates.some(t => t.status === "pending" && !(launched && t === last))) return operationProblems.pending;
  if (!launched) {
    const problem = describeTerminalIssue(last);
    if (problem) return problem;
    if (last.status !== "ok" || last.terminal.exitCode !== 0) return operationProblems.failed;
    if (!command && (!last.terminal.commands.length || diagnostics.has(last.terminal))) return operationProblems.unknown;
  }
  if (needsVersion) {
    const probe = [...all].reverse().find(t => t.status === "ok" && t.terminal.versionProbe && t.terminal.commands.length &&
      (!command || matchesOperationTarget(t.terminal, command)) &&
      (!mode || t.terminal.nodeVersionProbe && (mode === "either" || mode === t.terminal.nodeVersionProbe)));
    if (!probe || mode && !probe.terminal.versions.length) return operationProblems.unknown;
    if (required.length === 1 && !probe.terminal.versions.includes(required[0])) return operationProblems.mismatch;
  }
  if (marker === "VERIFY_FAILED") return operationProblems.failed;
}
