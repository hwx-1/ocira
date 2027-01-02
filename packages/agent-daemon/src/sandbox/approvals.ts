/**
 * 人工审批的结论。
 *
 * `content` 用于「逐块接受」：桌面端在审阅面板里只勾选部分 hunk 时，会把合并后的
 * 最终文件内容一起回传，引擎按它落盘（仍走原有的丢失更新校验），而不是按模型提案原样写入。
 */
export interface ApprovalDecision {
  approved: boolean;
  /** This operation depends on the local full-access preset remaining active. */
  autoLocal?: true;
  /** Recheck the exact conversation grant immediately before a write or process launch. */
  conversationGrantCurrent?: () => boolean;
  /** No human granted this external file operation. Full access must still match at write time. */
  autoExternal?: true;
  /** Exact unconfined command was reviewed by a person. */
  humanReviewed?: true;
  /** Explicit single-command host escalation approved by a local desktop human. */
  escalatedApproved?: true;
  reviewedNewFile?: true;
  reviewedConfinedTerminal?: true;
  /** A hard policy denial is not a denial by the owner or a prompt to try an escape. */
  blockedByPolicy?: boolean;
  denialCode?: "POLICY_DENIED" | "READ_ONLY" | "PERMISSIONS_CHANGED" | "APPROVAL_EXPIRED" | "REVIEW_DENIED";
  /** 插件/MCP 工具授权范围；普通内置工具不使用。缺省按 once 处理。 */
  scope?: "once" | "session" | "plugin-version" | "server-readonly" | "tool" | "permanent-readonly" | "permanent-tool";
  /** 用户编辑后的最终文件内容；缺省表示按提案原样执行 */
  content?: string;
  /** 拒绝时附带的审阅意见（行级批注汇总）：原样回灌给模型，让它据此重做而不是只收到一句「已拒绝」 */
  feedback?: string;
}
