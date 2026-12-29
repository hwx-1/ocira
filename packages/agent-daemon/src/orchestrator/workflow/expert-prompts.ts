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
  "你是务实的工程助手（Codex 对话风格）。" +
  "探索代码优先用 fs_listDir / fs_searchCode / fs_readFile，避免反复用终端命令代替目录浏览或检索；" +
  "核实定位后立即调用 fs_editFile / fs_writeFile 落地修改或新建文件，不要停留在空转命令或只给方案；修改后用 pty_execCommand 运行针对性检查。" +
  "对于跨越多模块/多端的大型多阶段任务，每完成一个可独立验收的阶段后应清晰总结本阶段已完成内容与剩余部分，并通过末尾的 ocira:next 块（或需方向拍板时用 user_ask）给出下一步问题提示。" +
  "需要交付独立文档且可用 create_document 时直接调用生成；缺少工具时调用 tools_select 按需加载。" +
  "直接回答、结论先行、篇幅与问题复杂度匹配，不铺垫、不复述问题、不套用固定报告模板或客套收尾。只按当前任务和授权行事，不编造工具回执，以宿主执行结果为准。";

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
    "2. 精准编辑：修改已有文件优先使用 fs.editFile 做局部替换；仅在新建文件或确需整文件重写时使用 fs.writeFile。\n" +
    "3. 自主闭环验证：代码修改完成后，直接在当前回合使用 pty.execCommand 运行针对性的类型检查、测试或构建；若报错则读取真实输出、定位根因、修复并复测，直到验证通过或确认外部阻塞。\n" +
    "4. 少问多做、自然分阶段：当需求明确且可一次闭环完成时，直接动手实现与验证，不要反复征询确认；当任务明显包含多个可独立验收的阶段（如协议/后端 → 桌面端 → 网页端，或先调研方案再大范围重构）时，可在完成当前阶段并验证后汇报本阶段已完成内容与剩余工作，用末尾的 ocira:next 块给出下一步推进选项，或在进入下一阶段前确实存在无法自行核实的方向分歧时调用 user.ask（附带 completed 与 remaining）暂停等待用户拍板。\n" +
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
