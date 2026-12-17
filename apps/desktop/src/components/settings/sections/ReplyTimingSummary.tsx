import React, { useSyncExternalStore } from "react";
import { useI18n } from "../../../lib/i18n";
import { replyTimings, type TimingRow } from "../../../lib/reply-timing";
import { Button, Card } from "../primitives";

const ms = (n?: number) => n === undefined ? "—" : n.toLocaleString() + " ms";
// Rejections accumulate over the turn, but the token breakdown only describes its latest check.
function BudgetNotice({ row, en }: { row: TimingRow; en: boolean }) {
  if (!row.contextRejections) return null;
  const excess = row.contextEstimatedTokens !== undefined && row.contextInputLimit !== undefined
    ? row.contextEstimatedTokens - row.contextInputLimit : 0;
  return (
    <p className="mt-1 pl-4 leading-relaxed">
      {en ? "Some requests were blocked locally before reaching the provider."
        : "本轮有请求在发送前被本地预算检查拦截，并非服务商拒绝。"}
      {excess > 0 && (en
        ? ` Latest input exceeds the safe limit by about ${excess.toLocaleString()} tokens. Check the model endpoint’s context window.`
        : `最近一步预计超出安全上限 ${excess.toLocaleString()} tokens，请核对模型接口实际支持的上下文窗口。`)}
    </p>
  );
}

export function ReplyTimingSummary() {
  const { lang } = useI18n();
  const en = lang === "en";
  const samples = useSyncExternalStore(replyTimings.subscribe, replyTimings.getSnapshot, replyTimings.getSnapshot);
  if (!samples.length) return null;
  const stages: [keyof TimingRow, string][] = [
    ["acceptedMs", en ? "RPC accepted" : "桌面 · 已接单"],
    ["bridgeMs", en ? "First reply received" : "桌面 · 收到首字"],
    ["commitMs", en ? "React commit" : "桌面 · 正文挂载"],
    ["frameMs", en ? "First eligible frame" : "桌面 · 首个可见帧（估算）"],
    ["queueMs", en ? "Dequeued" : "引擎 · 结束排队"],
    ["preparedMs", en ? "Initial preparation" : "引擎 · 初始准备完成"],
    ["firstAttemptMs", en ? "First adapter start" : "引擎 · 首次调用模型"],
    ["firstSignalMs", en ? "First stream signal" : "引擎 · 首个流信号"],
    ["firstTextMs", en ? "First public text" : "引擎 · 首段正文"],
    ["engineMs", en ? "Engine total" : "引擎 · 总耗时"],
    ["relayPrepareMs", en ? "Relay preparation" : "中继 · 请求准备"],
    ["relayFirstMs", en ? "Relay to first event" : "中继 · 上游首事件（含换线）"],
    ["relayAttempts", en ? "Upstream attempts" : "中继 · 上游尝试次数"],
    ["plans", en ? "Plans" : "规划次数"], ["planMs", en ? "Planning" : "规划耗时"],
    ["summaries", en ? "Summary requests" : "摘要请求"], ["compactionMs", en ? "Summarizing" : "摘要耗时"],
    ["contextWindow", en ? "Latest window (tokens)" : "最近一步 · 上下文窗口（tokens）"],
    ["contextInputLimit", en ? "Latest safe input limit (tokens)" : "最近一步 · 安全输入上限（tokens）"],
    ["contextEstimatedTokens", en ? "Latest input (estimated tokens)" : "最近一步 · 预计输入（tokens）"],
    ["contextSystemTokens", en ? "↳ System instructions (est. tokens)" : "↳ 系统指令（估算 tokens）"],
    ["contextToolsTokens", en ? "↳ Tool definitions (est. tokens)" : "↳ 工具定义（估算 tokens）"],
    ["contextMessageTokens", en ? "↳ Messages and framing (est. tokens)" : "↳ 消息及封装（估算 tokens）"],
    ["contextProjectedAssistantMessages", en ? "Latest: prior replies excerpted" : "最近一步 · 节选的历史回复数"],
    ["contextPolicyBlocks", en ? "Latest: Project policy blocks" : "最近一步 · 项目规则块"],
    ["contextMemoryBlocks", en ? "Latest: Memory blocks loaded" : "最近一步 · 已加载的记忆块"],
    ["contextMemoryOmitted", en ? "Latest: Memory blocks omitted" : "最近一步 · 未加载的记忆块"],
    ["contextSkillBodies", en ? "Latest: Full skills loaded" : "最近一步 · 已加载的技能全文"],
    ["contextSkillDeferred", en ? "Latest: Bot or pinned skills not loaded in full" : "最近一步 · 未加载全文的 Bot 或固定技能"],
    ["contextSkillIndexesOmitted", en ? "Latest: Plugin skills not listed" : "最近一步 · 未加载的插件技能目录项"],
    ["contextOmittedDetails", en ? "Optional records omitted" : "最近一步 · 未载入的补充资料数"],
    ["contextOmittedMessages", en ? "Optional turns omitted (messages)" : "最近一步 · 未载入的群消息数"],
    ["contextCompactions", en ? "Context reductions" : "上下文压缩次数"],
    ["contextRejections", en ? "Local budget rejections" : "本地预算拦截次数"],
    ["fallbacks", en ? "Fallbacks" : "切换通道"], ["retries", en ? "Retries" : "重试次数"],
    ["retryWaitMs", en ? "Backoff" : "重试等待"]
  ];
  return (
    <Card title={en ? "Response timing" : "回复耗时"} right={<Button onClick={replyTimings.clear}>{en ? "Clear" : "清空"}</Button>}>
      <p className="mb-2 text-[11.5px] text-fg-faint">
        {en ? "Last 20 in this window. Timings start in each process; stages overlap. No messages or account data saved."
          : "仅保留本窗口最近 20 条，不记录内容或账号。各端独立计时，阶段有重叠，不可累加。"}
      </p>
      {samples.map((row, i) => (
        <details key={samples.length - i} className="py-1 text-xs text-fg-muted">
          <summary className="cursor-pointer py-1">
            {en ? row.kind : ({ chat: "对话", task: "任务", group: "群聊成员" })[row.kind]} ·&nbsp;
            {en ? row.status : ({ done: "完成", error: "失败", cancelled: "已取消", waiting: "等待输入" })[row.status]} ·&nbsp;
            {en ? "First text " : "首字 "}{ms(row.bridgeMs ?? row.firstTextMs)} · {en ? "Total " : "总计 "}{ms(row.totalMs ?? row.engineMs)}
            {row.calls !== undefined && (en ? ` · ${row.calls} calls / ${row.attempts} attempts` : ` · ${row.calls} 次调用 / ${row.attempts} 次尝试`)}
            {Boolean(row.contextRejections) && <span className="text-amber">{en ? " · Local budget check blocked a request" : " · 本地预算拦截"}</span>}
          </summary>
          <BudgetNotice row={row} en={en} />
          <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 py-2 pl-4 tabular-nums">
            {stages.map(([field, label]) => typeof row[field] === "number" && (
              <React.Fragment key={field}><dt>{label}</dt><dd>{field.endsWith("Ms") ? ms(row[field] as number) : row[field].toLocaleString()}</dd></React.Fragment>
            ))}
          </dl>
        </details>
      ))}
    </Card>
  );
}
