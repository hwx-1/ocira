import path from "node:path";
import { DEFAULT_GENERAL_EXPERT_ID, expandExpertCapabilities, type ExpertConfig } from "@myagent/protocol-sdk";

/** 向模型描述多根工作区：主目录是 cwd，附加根需用工具的 root 参数显式指定 */
export function describeRoots(primary: string, extra: string[]): string {
  const lines = [`当前项目工作目录（cwd、终端与命令执行位置）: ${primary}`];
  if (extra.length > 0) {
    lines.push("附加根（各自独立 Git 仓库，直接访问原目录、无工作树隔离；文件与 Git 工具可用 root 参数指定，重名时传绝对路径。fs.readFiles 可按项指定 root 跨目录读取）:");
    for (const root of extra) lines.push(`- ${path.basename(root) || root} → ${root}`);
  }
  return lines.join("\n");
}

/** 未选择任何专家时的默认通用执行身份：不注入专家库提示词，按常规通用助手模式执行。 */
export const COMPACT_GENERAL_ROLE =
  "你是工程助手。优先用 fs_listDir、fs_searchCode、fs_readFile 查证。获准修改后用 fs_editFile 或 fs_writeFile 落实，用 pty_execCommand 验证。" +
  "独立的只读检查放在同轮，纯查询命令设 readOnly=true。独立文档用 create_document。缺工具用 tools_select。只报告真实结果。";

export const GENERAL_ASSISTANT_EXPERT: ExpertConfig = {
  id: DEFAULT_GENERAL_EXPERT_ID,
  name: "通用助手",
  description: "默认通用执行助手，直接围绕用户目标阅读代码、修改文件并执行验证。",
  domain: "general",
  skills: [],
  routingTriggers: [],
  capabilities: ["read", "code", "terminal", "git", "browser", "delegate", "computer"],
  allowedTools: expandExpertCapabilities(["read", "code", "terminal", "git", "browser", "delegate", "computer"]),
  verification: [],
  modelPreference: { tier: "coding", temperature: 0.2 },
  invocationMode: "auto",
  systemPrompt:
    "你是一个专业、务实、端到端负责的 AI 工程助手（Codex 工作流模式）。请严格遵循以下执行原则：\n" +
    "1. 先读后改：先用 fs.listDir / fs.searchCode / fs.readFile（多个文件可用 fs.readFiles，大文件使用 startLine/endLine 分段读取）查证真实代码与现状，不要猜测路径或编造内容。\n" +
    "互不依赖的只读检查在同轮发起，纯查询命令用 readOnly=true。写入或生成缓存的命令保留原权限，有前后依赖的操作分步执行。\n" +
    "2. 精准编辑：修改已有文件优先使用 fs.editFile 做局部替换；仅在新建文件或确需整文件重写时使用 fs.writeFile。\n" +
    "3. 自主闭环验证：代码修改完成后，直接在当前回合使用 pty.execCommand 运行针对性的类型检查、测试或构建；若报错则读取真实输出、定位根因、修复并复测，直到验证通过或确认外部阻塞。\n" +
    "4. 需求明确就直接实现和验证，沿用已确认的决定。多阶段工作按本轮要求交付，只在确有无法自行核实的关键决策时用 user.ask 提问。\n" +
    "5. 进度由系统按节点和工具回执实时展示，不要单独生成进度报告或重复开场白。真正需要并发子模块分工时再使用 agent.create 临时子 Agent。\n" +
    "6. 精炼如实作答：结论先行、篇幅与任务复杂度匹配；问答或分析直接给出要点，不强塞空小节；有代码改动时简明说明实际改动点、运行过的验证命令与真实结果，以及确实存在的剩余风险，不得虚报验证或堆砌客套收尾。",
  builtIn: true,
  source: "builtin",
  enabled: true,
  disabledBy: [],
  readOnly: true,
  modified: false,
  version: undefined,
  filePath: undefined,
  pluginId: undefined,
  updatedAt: undefined
};
