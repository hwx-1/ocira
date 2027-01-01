import { randomUUID } from "node:crypto";
import type { TaskInput } from "@myagent/protocol-sdk";
import { fileIssueMessage } from "./decision.js";

export const FILE_SETUP_NODE = "workspace_access";

/** A local prerequisite, never an approval. No project setup or executor
 * has run. The next attempt must obtain a fresh baseline and authority. */
export class FileSetupRequired extends Error {
  readonly input: TaskInput;

  constructor(round: number, issue: "read_only" | "policy_denied") {
    const summary = fileIssueMessage(issue) + " 本步已暂停，尚未执行项目脚本或写入文件。";
    const question = "请核对本机项目的写入范围和审批设置。调整完成后要重新检查吗？";
    super(summary + "\n\n" + question);
    this.input = { round, requestId: randomUUID(), sections: [{
      nodeId: FILE_SETUP_NODE, summary,
      questions: [{ question, options: ["已在本机处理，重新检查并继续原任务"] }]
    }] };
  }
}
