/**
 * 人工审批的结论。
 *
 * `content` 用于「逐块接受」：桌面端在审阅面板里只勾选部分 hunk 时，会把合并后的
 * 最终文件内容一起回传，引擎按它落盘（仍走原有的丢失更新校验），而不是按模型提案原样写入。
 */
export interface ApprovalDecision {
  approved: boolean;
  /** 用户编辑后的最终文件内容；缺省表示按提案原样执行 */
  content?: string;
}
