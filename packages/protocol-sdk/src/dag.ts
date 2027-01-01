import { z } from "zod";

export const DagNodeStatusSchema = z.enum([
  "pending",
  "running",
  "waiting_approval",
  "completed",
  "failed"
]);

export type DagNodeStatus = z.infer<typeof DagNodeStatusSchema>;

/** Safe to display in task events and persisted group progress. nodeId refers to the cause, not a summary node. */
export interface DagFailure {
  nodeId: string;
  stage: "planning" | "preparation" | "execution" | "verification" | "repair" | "retest" | "orchestration";
  summary: string;
}

// Accept nullish provider input without advertising a weaker JSON Schema.
// The wire format sent to non-strict SDKs continues to prefer omission.
const omitted = (value: unknown) => value === null ? undefined : value;

export const PlannedDagNodeSchema = z.object({
  id: z.string().describe("节点唯一英文短ID，如 step_1, step_2"),
  title: z.string().describe("该步骤的简短中文任务标题"),
  expertId: z.string().describe("分配执行的专家ID，必须严格从提供的可用专家列表中选择"),
  instruction: z.string().describe("发给该专家的具体执行指令与验收标准"),
  // Some structured-output adapters encode an omitted field as null.
  // An explicit [] has its own read-only meaning and must survive parsing.
  writePaths: z.preprocess(omitted, z.array(z.string().min(1).max(512)).max(16).optional()).describe("仅并行写入拆分子任务时填写主项目内相对文件或目录。单步任务、需要运行终端命令的节点以及 isVerificationStep=true 的验证节点必须省略此字段。空数组表示只读，会禁用编辑和终端。"),
  dependsOn: z.preprocess(omitted, z.array(z.string()).default([])).describe("前置依赖的节点ID列表，无依赖则为空数组实现并行"),
  isVerificationStep: z.preprocess(omitted, z.boolean().default(false)).describe("是否需要独立的验收证据"),
  verificationKind: z.preprocess(omitted, z.enum(["code", "operation"]).optional()).describe("仅独立验收节点填写。代码测试、构建或静态审计为 code，环境、安装、命令结果核验为 operation")
});

export const DagExecutionPlanSchema = z.object({
  goalSummary: z.string().describe("对用户复杂需求的整体架构拆解摘要"),
  nodes: z.array(PlannedDagNodeSchema).min(1).max(8)
});

// The executor consumes normalized values, never wire nulls.
export type PlannedDagNode = z.output<typeof PlannedDagNodeSchema>;
export type DagExecutionPlan = z.output<typeof DagExecutionPlanSchema>;
