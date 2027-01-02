import { assignmentText } from "./instruction.js";
/** Scope of an environment handoff. Inputs (e.g. package.json) are not outputs.
 * Never infer an exemption for a mixed implementation or a requested artifact. */
export function environmentStep(title: string, instruction: string) {
  const body = assignmentText(instruction);
  const text = title + "\n" + body;
  const setup = /(?:解除|修复|排除|解决|搭建|恢复|准备|配置|补齐|安装|检查|验证|核验|排查).{0,32}(?:工具链|运行环境|开发环境|编译环境|构建环境|原生环境|真机环境|真机|模拟器|沙箱|环境阻塞|环境依赖|(?:Rust|Cargo|Bun|Node(?:\.js)?|nvm|Tauri|Python|JDK|Xcode|Android|SDK|ADB|CocoaPods|Flutter|Harmony)(?:\s|版本|缺失|环境|$))|\b(?:set up|install|unblock|prepare|verify|restore)\b.{0,32}\b(?:toolchain|environment|rust|cargo|bun|node|python|xcode|android|adb|simulator|device|sandbox)\b/iu;
  if (!setup.test(title)) return false;
  const positive = text.replace(/(?:不要|不得|无需|不必|禁止|不允许|不能|不需要|不|勿)(?:直接|擅自)?(?:修改|更改|变更|写入|编辑|提交|改动|触碰|调整)[^，。\n；]{0,32}|\b(?:do not|don't|without)\s+(?:modify\w*|edit\w*|chang\w*|commit\w*)[^,.\n]{0,36}/giu, "");
  if (/(?:新建|新增|增补|写入|修改|改动|编辑|创建|更新|修复|调整|编写|补充|落盘|保存|提交|交付|变更|生成|输出|提供|添加|维护).{0,28}(?:\.[a-z]{1,10}\b|(?:项目|仓库)配置|文件|源码|代码|脚本|组件|补丁|测试用例|文档|锁文件|清单文件|配置项|布局|界面)|(?:git\s+commit|提交到仓库|提交[一份个次]*变更|必交文件：)|\b(?:edit|write|create|modify|commit|update|add|patch)\b.{0,32}(?:\.\w+\b|file|code|script|project|config|test|source)/iu.test(positive)) return false;
  return /(?:不|无需|不得|禁止|勿)(?:擅自)?(?:修改|改动|变更|写入|编辑|提交)(?:项目|仓库|任何|源|代码|文件)|(?:用户级|临时|隔离|本机|系统级|现有)(?:环境|工具链|安装|依赖|目录|配置|隔离)|环境变量|命令行|启动命令|\b(?:PATH|--version|command -v|which|rustup|nvm|brew)\b/iu.test(text);
}

/** Continue to require an actual environment observation even after correcting
 * the Git contract. An explicit launch target is an acceptance condition,
 * not a command for the host to execute. */
export function environmentRequirement(step?: { planKind?: string; title: string; instruction: string }) {
  if (step?.planKind !== "verify" || !environmentStep(step.title, step.instruction)) return;
  const body = assignmentText(step.instruction);
  const launches = Array.from(body.matchAll(/(?:实际|直接|必须|随后|并|再|^|[，。；\n ])(?:执行|运行|启动)\s*[\x60“"]?((?:pnpm|npm|yarn|bun)(?:\s+run)?\s+(?:desktop:dev|tauri\s+dev|dev))(?=[^\w:.-]|$)/giu))
    .filter(match => !/(?:禁止|不|不要|无需|不得|避免)[^。\n，；]{0,20}$/u.test(body.slice(0, match.index)));
  return { command: launches.length === 1 ? launches[0]![1] : undefined };
}
