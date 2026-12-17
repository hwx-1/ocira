import { z } from "zod";

export const DagNodeStatusSchema = z.enum([
  "pending",
  "running",
  "waiting_approval",
  "completed",
  "failed"
]);

export type DagNodeStatus = z.infer<typeof DagNodeStatusSchema>;

export const PlannedDagNodeSchema = z.object({
  id: z.string().describe("节点唯一英文短ID，如 step_1, step_2"),
  title: z.string().describe("该步骤的简短中文任务标题"),
  expertId: z.string().describe("分配执行的专家ID，必须严格从提供的可用专家列表中选择"),
  instruction: z.string().describe("发给该专家的具体执行指令与验收标准"),
  writePaths: z.array(z.string().min(1).max(512)).max(16).optional().describe("主项目内允许编辑的相对文件或目录，不含通配符；空数组只读，省略时按独占调度。声明后禁用终端和转派。"),
  dependsOn: z.array(z.string()).default([]).describe("前置依赖的节点ID列表，无依赖则为空数组实现并行"),
  isVerificationStep: z.boolean().default(false).describe("是否为运行测试/编译/审计的验证节点")
});

export const DagExecutionPlanSchema = z.object({
  goalSummary: z.string().describe("对用户复杂需求的整体架构拆解摘要"),
  nodes: z.array(PlannedDagNodeSchema).min(1).max(8)
});

// FIX: 用 z.output<> 而不是 z.infer<>，让带 default() 的字段在类型侧变成必填
export type PlannedDagNode = z.output<typeof PlannedDagNodeSchema>;
export type DagExecutionPlan = z.output<typeof DagExecutionPlanSchema>;
