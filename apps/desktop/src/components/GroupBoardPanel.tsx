import React, { useState } from "react";
import { Ban, ListChecks, Play, Plus, Trash2 } from "lucide-react";
import { relativeTime, type BotInfo, type GroupBoardTaskView } from "../lib/workspace-types";
import { BotAvatar } from "./BotAvatar";
import { chatScrollColumn } from "../lib/layout-column";

const STATUS_LABEL: Record<GroupBoardTaskView["status"], string> = {
  open: "待认领",
  claimed: "已认领",
  pending_approval: "待审批",
  revising: "修订中",
  approved: "已通过",
  queued: "排队中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消"
};

const STATUS_CHIP: Record<GroupBoardTaskView["status"], string> = {
  open: "bg-active text-fg-muted",
  claimed: "bg-blue/10 text-blue",
  pending_approval: "bg-amber-bg text-amber",
  revising: "bg-amber-bg text-amber",
  approved: "bg-green-bg text-green",
  queued: "bg-active text-fg-muted",
  running: "bg-blue/10 text-blue",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  cancelled: "bg-active text-fg-faint"
};

const INPUT =
  "oc-field w-full rounded-lg bg-surface px-2.5 py-1.5 text-xs text-fg";
const PRIMARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";
const SECONDARY_BTN =
  "flex items-center justify-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 text-[12.5px] font-medium text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50";
const ICON_BTN =
  "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg";

interface GroupBoardPanelProps {
  tasks: GroupBoardTaskView[];
  bots: BotInfo[];
  disabled: boolean;
  onCreate: (tasks: { title: string; instruction: string }[]) => Promise<void>;
  onCancel: (boardTaskId: string) => Promise<void>;
  onDelete: (boardTaskId: string) => Promise<void>;
  /** 让群内 Bot 各自认领一条任务并开工（发送任务板模式消息） */
  onDispatch: () => Promise<void>;
  onOpenTask: (taskId: string) => void;
  /** 与群聊消息共用同一栏宽 */
  dockOpen?: boolean;
}

/** 群任务板：发布任务 → Bot 各自认领 → 阶段性汇报 → 结算，卡片墙形式呈现 */
export function GroupBoardPanel({ tasks, bots, disabled, onCreate, onCancel, onDelete, onDispatch, onOpenTask, dockOpen }: GroupBoardPanelProps) {
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const botOf = new Map(bots.map((bot) => [bot.id, bot]));
  const openCount = tasks.filter((task) => task.status === "open").length;

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const publish = () =>
    run(async () => {
      if (!title.trim() || !instruction.trim()) throw new Error("请填写任务标题与执行指令");
      await onCreate([{ title: title.trim(), instruction: instruction.trim() }]);
      setTitle("");
      setInstruction("");
    });

  return (
    <div className={`${chatScrollColumn(dockOpen)} flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pt-4 pb-3`}>
      <div className="w-full rounded-2xl bg-subtle/75 p-3.5">
        <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-fg">
          <ListChecks size={13} />
          发布任务到任务板
          <span className="text-[11px] font-normal text-fg-faint">（每条任务只会被一个 Bot 认领；发布后空闲 Bot 会自动认领）</span>
        </div>
        <input
          className={`${INPUT} mb-1.5`}
          aria-label="任务标题"
          placeholder="任务标题，如「补齐鉴权中间件单测」"
          value={title}
          disabled={disabled || busy}
          onChange={(e) => setTitle(e.target.value)}
        />
        <textarea
          className={`${INPUT} min-h-[72px] resize-y`}
          aria-label="执行指令与交付标准"
          placeholder="自包含的执行指令与交付标准（Bot 认领后按此执行）"
          value={instruction}
          disabled={disabled || busy}
          onChange={(e) => setInstruction(e.target.value)}
        />
        <div className="mt-2 flex items-center gap-2">
          <button type="button" className={PRIMARY_BTN} disabled={disabled || busy} onClick={() => void publish()}>
            <Plus size={13} />
            发布任务
          </button>
          <button
            type="button"
            className={SECONDARY_BTN}
            disabled={disabled || busy || openCount === 0}
            title={openCount === 0 ? "任务板没有待认领任务" : "无需手动触发：发布后会自动派发空闲 Bot 认领；点这里可立即再派发一轮"}
            onClick={() => void run(onDispatch)}
          >
            <Play size={12} />
            让 Bot 认领并开工（{openCount} 条待认领）
          </button>
          {error && <span className="text-[11.5px] text-red">{error}</span>}
        </div>
      </div>

      {tasks.length === 0 ? (
        <div className="m-auto text-center text-xs leading-[1.7] text-fg-faint">
          任务板还是空的。发布任务后，群内空闲 Bot 会自动认领一条并开工（也可点「让 Bot 认领并开工」立即派发）。
        </div>
      ) : (
        <div className="flex w-full flex-col gap-2">
          {tasks.map((task) => {
            const claimer = task.claimedByBotId ? botOf.get(task.claimedByBotId) : undefined;
            const active = task.status === "open" || task.status === "claimed";
            return (
              <div className="rounded-xl bg-subtle/50 px-3.5 py-3 text-[12.5px]" key={task.id}>
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate font-semibold text-fg" title={task.title}>
                    {task.title}
                  </span>
                  <span className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_CHIP[task.status]}`}>
                    {STATUS_LABEL[task.status]}
                  </span>
                  {task.taskId && (
                    <button type="button" className={SECONDARY_BTN} onClick={() => onOpenTask(task.taskId!)}>
                      查看任务
                    </button>
                  )}
                  {active && (
                    <button
                      type="button"
                      className={ICON_BTN}
                      title="取消任务"
                      disabled={busy}
                      onClick={() => void run(() => onCancel(task.id))}
                    >
                      <Ban size={12} />
                    </button>
                  )}
                  {!active && (
                    <button
                      type="button"
                      className={ICON_BTN}
                      title="从任务板删除"
                      disabled={busy}
                      onClick={() => void run(() => onDelete(task.id))}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
                <p className="mt-1 whitespace-pre-wrap break-words text-fg-muted">{task.instruction}</p>
                <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-fg-faint">
                  {claimer ? (
                    <>
                      <BotAvatar avatar={claimer.avatar} size="xs" />
                      <span>认领者：{claimer.name}</span>
                    </>
                  ) : (
                    <span>{task.publisher === "user" ? "由用户发布" : `由 ${botOf.get(task.publisher)?.name ?? "Bot"} 发布`}</span>
                  )}
                  <span>· {relativeTime(task.updatedAt)}</span>
                </div>
                {task.progress.length > 0 && (
                  <ul className="mt-1.5 flex flex-col gap-1 pl-2.5">
                    {task.progress.slice(-5).map((entry, idx) => (
                      <li className="text-[11.5px] leading-[1.6] text-fg-muted" key={`${entry.timestamp}_${idx}`}>
                        <span className="font-medium text-fg">【{entry.phase}】</span>
                        {typeof entry.percent === "number" && <span className="text-fg-faint">（{entry.percent}%）</span>}
                        {entry.summary}
                      </li>
                    ))}
                  </ul>
                )}
                {task.output && (
                  <p className="mt-1.5 max-h-40 overflow-y-auto rounded-lg bg-subtle/70 px-2 py-1.5 leading-6 whitespace-pre-wrap break-words text-fg">
                    {task.output}
                  </p>
                )}
                {task.error && <p className="mt-1.5 text-[11.5px] text-red">{task.error}</p>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
