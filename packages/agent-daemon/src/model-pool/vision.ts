import type { CoreMessage } from "ai";
import { publicTextStream, replaceTextStep } from "./text-continuation.js";
import { modelPool } from "./gateway.js";
import { attachmentDataURL } from "../system/attachments.js";
import type { TaskModelSelection } from "../orchestrator/dag-engine.js";

/**
 * 图片识别：把附件图片交给模型池中具备 vision 能力的通道分析，
 * 产出结构化描述并入任务上下文（按设计稿改 UI / 截图报错定位等场景）。
 * 无可用视觉通道时抛出友好错误，由上层决定降级或报错。
 */
export async function analyzeImages(
  attachments: { filePath: string; mimeType: string; name: string; dataUrl?: string }[],
  userPrompt: string,
  abortSignal?: AbortSignal,
  modelSelection?: TaskModelSelection
): Promise<string> {
  const parts: CoreMessage["content"] = [
    {
      type: "text",
      text:
        `用户的工程任务指令：${userPrompt}\n\n` +
        `请按输入顺序编号、逐张分析并结合用户问题比较以下 ${attachments.length} 张图片，输出对执行任务最有用的信息：` +
        "界面截图请描述布局、组件、文案与视觉规格；报错截图请提取完整错误文本与堆栈；设计稿请给出可实现的样式参数。" +
        "用简洁的中文分条输出，不要臆测图片中不存在的内容。"
    },
    ...attachments.map((a) => ({
      type: "image" as const,
      image: a.dataUrl ?? attachmentDataURL(a),
      mimeType: a.mimeType
    }))
  ];

  const result = modelPool.streamWithFallback({
    traceId: `vision_${Date.now()}`,
    expertId: "vision-analyzer",
    tier: "vision",
    // Keep the same lock and effort as the task. Only Auto can fall back.
    preferredModelId: modelSelection?.preferredModelId,
    logicalModelId: modelSelection?.logicalModelId,
    strict: modelSelection?.strict,
    reasoningEffort: modelSelection?.reasoningEffort,
    endpointId: modelSelection?.endpointId,
    actualModelName: modelSelection?.actualModelName,
    source: modelSelection?.source,
    system: "你是严谨的视觉分析助手，负责把图片内容转写为工程任务可用的结构化上下文。",
    messages: [{ role: "user", content: parts }],
    abortSignal
  });

  let text = "";
  for await (const part of publicTextStream(result.fullStream)) {
    if (part.type === "text-delta") text += part.textDelta;
    else if (part.type === "step-finish") text = replaceTextStep(text, part);
    else if (part.type === "error") throw part.error instanceof Error ? part.error : new Error(String(part.error));
  }
  if (!text.trim()) throw new Error("视觉模型未返回有效分析结果");
  return text.trim();
}
