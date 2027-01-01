/**
 * 任务执行前副作用的统一顺序：
 * - 普通任务：环境/钩子 → 图片视觉分析 → MCP runtime sync，全部完成后再规划；
 * - 计划批准任务：initial 阶段直接返回，上述副作用只允许在 reviewPlan 通过后的 beforeTools 中执行。
 */
export interface ExecutionPreparationHooks {
  prompt: string;
  defer: boolean;
  executionRoot: string;
  prepareEnvironment: (cwd: string) => void | Promise<void>;
  inputGuidance?: () => string | undefined;
  analyzeImages: () => Promise<string>;
  syncPlugins: () => Promise<void>;
}

export interface PreparedTaskExecution {
  prompt: string;
  beforeTools?: (cwd: string) => Promise<{ promptPrefix?: string } | undefined>;
}

export async function prepareTaskExecution(hooks: ExecutionPreparationHooks): Promise<PreparedTaskExecution> {
  const prepare = async (cwd: string): Promise<{ promptPrefix?: string } | undefined> => {
    await hooks.prepareEnvironment(cwd);
    const visionPrefix = await hooks.analyzeImages();
    await hooks.syncPlugins();
    const prefix = [hooks.inputGuidance?.(), visionPrefix].filter(Boolean).join("\n\n");
    return prefix ? { promptPrefix: prefix } : undefined;
  };

  if (hooks.defer) {
    return { prompt: hooks.prompt, beforeTools: prepare };
  }

  const prepared = await prepare(hooks.executionRoot);
  const prefix = prepared?.promptPrefix;
  return {
    prompt: prefix ? `${prefix}\n\n${hooks.prompt}` : hooks.prompt
  };
}
