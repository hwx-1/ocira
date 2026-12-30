import path from "node:path";
import {
  extractTurnFollowUpBlock,
  type NextStepPrompt,
  type StageProgress,
  type TurnFollowUp
} from "@myagent/protocol-sdk";
import { isWorkspaceWriteTool } from "../sandbox/workspace-write-path.js";
import type { ToolLedgerEntry } from "./dependency-handoff.js";
import type { TaskTurnIntent } from "./prompt-intent.js";
import type { RuntimeDagNode } from "./workflow/contracts.js";
import { CONTINUE_WORKFLOW, SUMMARIZE_WORKFLOW } from "./workflow/resume.js";

function shortFileName(target: string): string {
  const norm = target.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = norm.split("/").filter(Boolean);
  if (parts.length <= 2) return norm;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function collectEditedFiles(entries: readonly ToolLedgerEntry[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const entry of entries) {
    const name = entry.toolName.replaceAll("_", ".");
    if (!isWorkspaceWriteTool(name) || entry.status !== "ok" || !entry.target?.trim()) continue;
    const label = shortFileName(entry.target.trim());
    if (seen.has(label)) continue;
    seen.add(label);
    files.push(label);
  }
  return files;
}

function collectValidationSummary(entries: readonly ToolLedgerEntry[]): {
  ran: number;
  passed: number;
  failed: number;
  lastCommand?: string;
} {
  let ran = 0;
  let passed = 0;
  let failed = 0;
  let lastCommand: string | undefined;
  for (const entry of entries) {
    if (entry.evidence !== "validation-command") continue;
    ran += 1;
    if (entry.status === "ok") passed += 1;
    else if (entry.status === "error") failed += 1;
    if (entry.target?.trim()) lastCommand = entry.target.trim();
  }
  return { ran, passed, failed, lastCommand };
}

function extractModelFollowUp(nodes: readonly RuntimeDagNode[], sourceNodeId?: string): TurnFollowUp | undefined {
  const ordered = sourceNodeId
    ? [...nodes.filter((n) => n.id === sourceNodeId), ...nodes.filter((n) => n.id !== sourceNodeId)]
    : [...nodes].reverse();
  for (const node of ordered) {
    if (node.status !== "completed" || node.requestedUserInput) continue;
    const fromDeliverable = extractTurnFollowUpBlock(node.deliverable).followUp;
    if (fromDeliverable) return fromDeliverable;
    const fromOutput = extractTurnFollowUpBlock(node.output).followUp;
    if (fromOutput) return fromOutput;
  }
  return undefined;
}

function buildStageFromExecution(
  nodes: readonly RuntimeDagNode[],
  editedFiles: readonly string[],
  validation: { ran: number; passed: number; failed: number; lastCommand?: string },
  status: "completed" | "failed"
): StageProgress | undefined {
  const workNodes = nodes.filter((n) => !n.isVerificationStep);
  const completedWork = workNodes.filter((n) => n.status === "completed");
  const skippedOrPending = workNodes.filter((n) => n.status === "pending" || n.skipped);

  const completed: string[] = [];
  if (workNodes.length > 1 && completedWork.length > 0) {
    for (const node of completedWork.slice(0, 4)) {
      if (node.title.trim()) completed.push(node.title.trim());
    }
  }
  if (editedFiles.length > 0) {
    const preview = editedFiles.slice(0, 3).join("、");
    completed.push(
      editedFiles.length > 3
        ? `已修改 ${preview} 等 ${editedFiles.length} 个文件`
        : `已修改 ${preview}`
    );
  }

  if (validation.ran > 0) {
    if (validation.failed > 0) {
      completed.push(`已运行 ${validation.ran} 项验证（${validation.failed} 项未通过）`);
    } else if (validation.passed > 0) {
      completed.push(`已通过 ${validation.passed} 项命令验证`);
    }
  }

  if (completed.length === 0) return undefined;

  const title = status === "failed"
    ? completedWork.length > 0
      ? `已完成 ${completedWork.length}/${workNodes.length} 个阶段步骤（当前受阻）`
      : "当前阶段执行受阻"
    : completedWork.length > 1
      ? `本阶段已完成（${completedWork.length} 个步骤）`
      : editedFiles.length > 0
        ? `本阶段改动已完成（${editedFiles.length} 个文件）`
        : "本阶段检查已完成";

  const remaining = skippedOrPending.length > 0
    ? `尚余：${skippedOrPending.slice(0, 3).map((n) => n.title).join("、")}`
    : undefined;

  return { title, completed: completed.slice(0, 5), ...(remaining ? { remaining } : {}) };
}

function dedupeSteps(steps: readonly NextStepPrompt[]): NextStepPrompt[] {
  const seen = new Set<string>();
  const out: NextStepPrompt[] = [];
  for (const step of steps) {
    const key = step.prompt.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(step);
    if (out.length >= 4) break;
  }
  return out;
}

export interface ResolveTurnFollowUpInput {
  status: "completed" | "waiting_input" | "failed";
  nodes: readonly RuntimeDagNode[];
  sourceNodeId?: string;
  finalAnswer: string;
  /** The live desktop graph already owns its stage summary and completion actions. */
  generatedWorkflow?: boolean;
  resumableWorkflow?: boolean;
  intent?: TaskTurnIntent;
}

/**
 * Resolve Codex-style stage completion handoff and contextual next-step prompts.
 * Prefers the model's structured `<!-- ocira:next {...} -->` block (zero extra LLM calls);
 * falls back to a factual, execution-grounded synthesis when absent.
 */
export function resolveTurnFollowUp(input: ResolveTurnFollowUpInput): TurnFollowUp | undefined {
  const { status, nodes, sourceNodeId, finalAnswer, intent } = input;
  // When waiting_input, the structured user.ask question card already owns the next step.
  if (status === "waiting_input") return undefined;

  const allLedger = nodes.flatMap((n) => n.toolLedger ?? []);
  const editedFiles = collectEditedFiles(allLedger);
  const validation = collectValidationSummary(allLedger);

  if (status === "completed") {
    if (nodes.some(n => n.skippedByUser)) return undefined;
    const fromModel = extractModelFollowUp(nodes, sourceNodeId);
    // A read-only workflow can deliver a design report without proposing an
    // implementation. Don't infer another round from words in that report.
    if (input.generatedWorkflow && !editedFiles.length) return fromModel;
    if (fromModel) {
      // Enrich with factual stage progress if the model gave nextSteps after real edits/multi-step work without a stage block.
      if (!fromModel.stage) {
        const inferredStage = buildStageFromExecution(nodes, editedFiles, validation, "completed");
        if (inferredStage) return { ...fromModel, stage: inferredStage };
      }
      return fromModel;
    }

    const answer = finalAnswer.trim();
    if (!answer && editedFiles.length === 0) return undefined;

    const stage = buildStageFromExecution(nodes, editedFiles, validation, "completed");
    const steps: NextStepPrompt[] = [];
    const targetHint = editedFiles.length > 0 ? path.basename(editedFiles[0]) : undefined;

    if (editedFiles.length > 0 && validation.ran === 0) {
      steps.push({
        label: "运行测试与类型检查",
        prompt: `运行针对 ${editedFiles.slice(0, 3).join("、")} 的类型检查和单元测试，确认本阶段改动无回归`,
        kind: "verify"
      });
    } else if (editedFiles.length > 0 && validation.failed > 0) {
      steps.push({
        label: "修复未通过的验证项",
        prompt: "根据上一轮失败的验证输出定位根因，完成修复并重新验证",
        kind: "continue"
      });
    }

    if (editedFiles.length > 0) {
      steps.push({
        label: "复核边界情况与潜在风险",
        prompt: `复核 ${targetHint ? `${targetHint} 等本阶段改动` : "本阶段改动"} 的边界条件、兼容性与潜在风险，给出需要补齐的项`,
        kind: "verify"
      });
      steps.push({
        label: "继续下一阶段开发",
        prompt: "基于目前已完成的内容，列出接下来最值得推进的下一阶段任务，并询问我需要确认的细节",
        kind: "continue"
      });
    } else if (/方案|规划|计划|设计|建议|步骤|\b(?:plan|proposal|options?|architecture)\b/i.test(answer) && intent !== "edit") {
      steps.push({
        label: "按该方案开始第一阶段实现",
        prompt: "按照上述方案开始落地第一阶段实现，完成后汇总进展并提示下一步",
        kind: "continue"
      });
      steps.push({
        label: "细化关键取舍与边界",
        prompt: "进一步对比关键设计取舍和潜在风险，并列出动工前需要我拍板的问题",
        kind: "question"
      });
      steps.push({
        label: "先补齐测试与验收标准",
        prompt: "先给出本方案的分阶段验收标准与测试清单",
        kind: "verify"
      });
    } else {
      steps.push({
        label: "拆解下一步行动计划",
        prompt: "结合目前讨论的结论，给出接下来的具体实施步骤，并指出需要我确认的问题",
        kind: "continue"
      });
      steps.push({
        label: "深入检查相关代码细节",
        prompt: "结合当前项目代码进一步核实相关实现细节与潜在影响范围",
        kind: "explore"
      });
    }

    const nextSteps = dedupeSteps(steps);
    if (nextSteps.length === 0) return undefined;
    return {
      ...(stage ? { stage } : {}),
      question: stage ? "本阶段已完成，接下来希望怎么推进？" : "接下来你想继续哪一步？",
      nextSteps
    };
  }

  // status === "failed": provide targeted recovery prompts grounded in the failure state.
  const failedNode = nodes.find((n) => n.status === "failed" && !n.skipped);
  if (input.resumableWorkflow || input.generatedWorkflow && nodes.some(n => n.skippedByUser || (n.autoSkipped && !n.recoveredBy))) {
    const omitted = nodes.filter(n => n.skippedByUser);
    const skipped = nodes.filter(n => n.skipped && !n.skippedByUser);
    const done = nodes.filter(n => n.status === "completed" && !n.requestedUserInput);
    const failed = nodes.filter(n => n.status === "failed" && !n.skipped && !n.recoveredBy);
    const remaining = [
      omitted.length && "按你的设置跳过了「" + omitted.map(n => n.title).join("」、「") + "」",
      failed.length && (failed.every(n => n.autoSkipped) ? "失败后已自动跳过「" : "未完成「") +
        failed.map(n => n.title).join("」、「") + "」",
      skipped.length && "因缺少前置结果已跳过「" + skipped.map(n => n.title).join("」、「") + "」"
    ].filter(Boolean).join("。");
    return {
      stage: {
        title: `本轮完成 ${done.length}/${nodes.length} 个步骤`,
        completed: done.slice(0, 6).map(n => n.title.trim().slice(0, 240)),
        remaining: remaining.slice(0, 300)
      },
      question: "本轮已结束，可以从已有进度继续。",
      nextSteps: [
        ...(!omitted.length ? [{ label: "继续未完成的步骤", kind: "continue" as const, hint: "先核对已有结果，避免重复执行",
          prompt: CONTINUE_WORKFLOW }] : []),
        { label: "汇总已有结果", kind: "explore", hint: "只读查看已完成、失败和跳过的步骤",
          prompt: SUMMARIZE_WORKFLOW }
      ]
    };
  }
  const stage = buildStageFromExecution(nodes, editedFiles, validation, "failed");
  const recoverySteps = dedupeSteps([
    {
      label: "定位失败原因并最小修复",
      prompt: failedNode
        ? `定位「${failedNode.title}」失败的根本原因，保留已完成内容并给出最小修复方案后重新验证`
        : "定位本轮失败的根本原因，保留已完成内容并给出最小修复方案",
      kind: "continue"
    },
    {
      label: "核对当前改动与剩余步骤",
      prompt: "先盘点当前已经完成的改动和文件状态，列出剩余待处理步骤与需要我确认的问题",
      kind: "question"
    }
  ]);

  return {
    ...(stage ? { stage } : {}),
    question: "本阶段执行受阻，希望如何继续处理？",
    nextSteps: recoverySteps
  };
}
