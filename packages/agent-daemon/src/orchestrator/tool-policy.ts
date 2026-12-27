import { expandExpertCapabilities } from "@myagent/protocol-sdk";

const READ_ONLY = /(?:只读(?=$|[\s，,。；;！!]|(?:审查|排查|检查|核查|核对|分析|评审|审计|验收|模式))|(?:只|仅)(?:做|进行|给|输出)?(?:分析|定位|审查|评审|解释|建议|方案)(?=$|[\s，,。；;！!])|\b(?:read[- ]only|(?:review|analy[sz]e|explain)[ -]only)\b)/iu;
const NO_WRITE = /(?:(?:(?:不要|不需要|禁止|无需|先不|暂不|(?<!分)别|不得)(?:分别)?|部分别)(?:修改|改动|更改|写入|编辑|动手)(?:任何(?:文件|代码)|文件|代码)?(?=$|[\s，,。；;！!])|\b(?:do not|don't|without|never)\s+(?:modify|edit|write|change)\s*(?:any files|files|code)?(?=$|[.!;,\n]))/iu;
const NO_TERMINAL = /(?:(?:(?:不要|不需要|禁止|无需|先不|暂不|(?<!分)别|不得)(?:分别)?|部分别)(?:运行|执行|使用终端|调用命令)(?:任何(?:命令|脚本)|命令|终端命令)?(?=$|[\s，,。；;！!])|\b(?:do not|don't|without|never)\s+(?:run|execute|use (?:the )?(?:terminal|shell))\s*(?:any commands|commands)?(?=$|[.!;,\n]))/iu;
const PHASED_EDIT_OR_RUN = /(?:随后|然后|之后|接着|最后|再).{0,24}(?:修改|修复|实现|重构|改写|落实|改动|运行|执行|验证|测试|typecheck|vitest|pytest|build)/iu;

/** Derive negative limits only from the real user turn, never a worker brief.
 * A shell is not a read-only escape hatch when writes are prohibited. */
export function taskToolRestrictions(request: string) {
  const globalReadOnly = READ_ONLY.test(request) && !PHASED_EDIT_OR_RUN.test(request);
  const noWrite = globalReadOnly || NO_WRITE.test(request);
  return { noWrite, noTerminal: noWrite || NO_TERMINAL.test(request) };
}

export const NO_DELEGATION = /(?:不(?:要|用|得|能)|禁止|无需|(?<!分)别)[^，。；！？,.;!?\n]{0,20}(?:并行|分工|派发|子智能体|子\s*agent)|\b(?:do not|don't|never|without)\s+(?:delegate|spawn)\b/iu;

type Limits = ReturnType<typeof taskToolRestrictions>;
const restricted = new Set([
  ...expandExpertCapabilities(["read", "git", "browser"]).map(name => name.replaceAll(".", "_")),
  "history_readRound", "group_readSource", "skill_host_read", "skill_host_readResource", "tools_select",
  "user_ask", "task_query", "agent_readHandoff", "agent_boardStatus", "agent_reportProgress",
  "agent_waitTasks", "agent_destroy", "agent_create", "agent_publishTask"
]);
const fileWrites = new Set(["fs_editFile", "fs_writeFile", "fs_writeAsset", "create_document"]);
const launches = new Set(["agent_create", "agent_publishTask", "task_spawn", "worker_message", "worker_ask"]);

/** Only narrow an already scoped catalog. Unclassified extensions are not read-only. */
export function allowsTool(name: string, limits: Limits, noDelegation = false) {
  if (!limits.noWrite && !limits.noTerminal && !noDelegation) return true;
  const key = name.replaceAll(".", "_");
  if (noDelegation && launches.has(key)) return false;
  return !limits.noWrite && (!limits.noTerminal || fileWrites.has(key)) || restricted.has(key);
}

/** One shared policy per workflow. A claim inherits live restrictions, but can only tighten its own. */
export class ToolPolicy {
  constructor(readonly limits: Limits, private noDelegation: boolean, private readonly parent?: ToolPolicy) {}

  static forRequest(request: string, analysis = false) {
    const limits = analysis ? { noWrite: true, noTerminal: true } : taskToolRestrictions(request);
    return new ToolPolicy(limits, analysis || NO_DELEGATION.test(request));
  }

  permits(name: string): boolean {
    // A read-only coordinator may assign scoped work. Its claims may not spawn more workers.
    if (this.parent && (this.limits.noWrite || this.parent.limits.noWrite) && launches.has(name.replaceAll(".", "_"))) return false;
    return allowsTool(name, this.limits, this.noDelegation) && (!this.parent || this.parent.permits(name));
  }

  restrict(updates: string[]) {
    for (const text of updates) {
      const next = taskToolRestrictions(text);
      this.limits.noWrite ||= next.noWrite;
      this.limits.noTerminal ||= next.noTerminal;
      this.noDelegation ||= NO_DELEGATION.test(text);
    }
  }

  /** A local CLI controls its own shell. Never relax the sandbox within a node or claim. */
  cliWriteGate(sandboxWritable: () => boolean) {
    let writable = sandboxWritable();
    return () => {
      writable &&= this.permits("pty_execCommand") && sandboxWritable();
      return writable;
    };
  }

  forClaim() { return new ToolPolicy({ noWrite: false, noTerminal: false }, false, this); }
}
