import { ModelIcon } from "./ModelIcon";
import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle, Archive, ArrowUp, Bot, Check, ChevronDown, ChevronRight, Cloud, GitBranch,
  Paperclip, Loader2, MessageSquare, Network, PanelRight, Pencil, Plus, RefreshCw, RotateCcw,
  Settings2, Sparkles, Square, Trash2, Undo2, X
} from "lucide-react";
import {
  BOT_CREATED_KICKOFF, extractBotActionProposals, isBotCreatedKickoff,
  type AttachmentInfo, type BotAutomation, type BotInfo, type BotRun, type ExpertConfig, type LocalSkillView, type LogicalModel, type TaskModelOption
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { BotActionCards } from "./BotActionCards";
import { BotAvatar } from "./BotAvatar";
import { BotInspector } from "./BotInspector";
import { BotModelSelector, type ReasoningEffort } from "./BotModelSelector";
import { useChat } from "../hooks/useChat";
import { chatColumnMax, chatScrollColumn } from "../lib/layout-column";
import { useScrollAnchor } from "../lib/scroll-anchor";
import { useCloudHistory } from "../hooks/useCloudHistory";
import { relativeTime, type ChatMessageView, type ProjectInfo } from "../lib/workspace-types";
import { usePrefs } from "../hooks/usePrefs";
import { useI18n } from "../lib/i18n";
import { filterExperts, groupExpertsByDomain } from "../lib/expert-groups";
import {
  detectSummonTrigger,
  rankSummonBots,
  rankSummonSkills,
  resolveInlineSummons,
  stripSummonTrigger,
  type SummonTriggerMatch
} from "../lib/summon-invocation";
import { shouldSendPrompt } from "../lib/shortcuts";
import { composerControl } from "../lib/composer-control";
import { SummonMenu, TurnBotBadge, TurnSkillBadges } from "./SummonMenu";
import { MenuItem, Picker } from "./Picker";
import { AssistantReply } from "./thread/AssistantReply";
import { CopyButton, Markdown } from "./thread/Markdown";
import { GeneratedAssetCards } from "./thread/GeneratedAssetCards";
import { parseGeneratedAssets, type GeneratedAssetView } from "../lib/generated-assets";
import { JumpToLatestButton } from "./thread/JumpToLatestButton";
import { useJumpToLatest } from "../hooks/useJumpToLatest";
import { MessageEditor } from "./thread/MessageEditor";
import { COMPACTING_LABEL, ThinkingRow, WorkingIndicator } from "./thread/ThreadPrimitives";
import { WaitingQueueBar } from "./thread/WaitingQueueBar";
import { clearDraft, loadDraft, saveDraft } from "../lib/draft-store";

import { COMPOSER_ATTACHMENT_ACCEPT, COMPOSER_ATTACHMENT_HINT, COMPOSER_ATTACHMENT_LABEL, MAX_COMPOSER_ATTACHMENTS,
  isImageAttachment, prepareComposerFiles, type ComposerAttachment } from "../lib/document-attachments";
import { DocumentCards, DocumentDraftChip } from "./thread/DocumentCards";

const EMPTY_FILES: ComposerAttachment[] = [];

interface ChatViewProps {
  chat: ReturnType<typeof useChat>;
  models: LogicalModel[];
  /** 任务模型池：用来判断哪些逻辑模型还没配通道（待激活） */
  taskModels?: TaskModelOption[] | null;
  /** 已启用的专家列表（仅普通对话可用，按需显式选择绑定） */
  experts?: ExpertConfig[];
  /** 可通过 @ 召唤的 Bot 列表 */
  bots?: BotInfo[];
  /** 可通过 / 召唤的本机 Skills 列表 */
  skills?: LocalSkillView[];
  onRefreshSkills?: () => void;
  disabled: boolean;
  /** 当前打开的项目目录：普通对话里 AI 生成的素材（图片/图标/PDF 等）会写进该项目的 myagent-assets/ */
  workspacePath?: string;
  /** 右侧工具/变更面板展开时对话栏收窄（与任务详情同一规则） */
  dockOpen?: boolean;
  toolbar?: React.ReactNode;
  onInspectExecution?: (taskId: string) => void;
  renderExecution?: (message: ChatMessageView, open: boolean, onClose: () => void) => React.ReactNode;
}

interface BotChatProps extends Omit<ChatViewProps, "chat"> {
  bot: BotInfo;
  projects: ProjectInfo[];
  automations?: BotAutomation[];
  botRuns?: BotRun[];
  visible: boolean;
  autoKickoff?: boolean;
  onKickoffConsumed?: () => void;
  onManage: () => void;
  onOpenTask: (taskId: string) => void;
  onUpdateBotModel?: (botId: string, preferredModelId: string | null) => Promise<void> | void;
  onRunAutomation?: (automationId: string) => Promise<void> | void;
}

export function BotChatView(props: BotChatProps) {
  const chat = useChat(!props.disabled, props.bot.id);
  const kickedRef = useRef(false);
  const [botSkills, setBotSkills] = useState<LocalSkillView[] | null>(null);

  const loadBotSkills = React.useCallback(async () => {
    if (props.disabled) return;
    try {
      const list = await daemonRpc.request<LocalSkillView[]>("skills.list", {
        botId: props.bot.id,
        ...(props.bot.projectPath ? { workspace: props.bot.projectPath } : {})
      });
      if (Array.isArray(list)) setBotSkills(list);
    } catch {
      // 回落到工作台级本机 Skills 列表
    }
  }, [props.disabled, props.bot.id, props.bot.projectPath]);

  useEffect(() => {
    void loadBotSkills();
  }, [loadBotSkills]);

  useEffect(() => {
    if (!props.autoKickoff || props.disabled || !props.visible || kickedRef.current) return;
    kickedRef.current = true;
    props.onKickoffConsumed?.();
    chat.newSession();
    void chat.send(BOT_CREATED_KICKOFF, [], props.bot.preferredModelId ?? undefined);
  }, [props.autoKickoff, props.disabled, props.visible, props.bot.preferredModelId, props.onKickoffConsumed, chat]);

  return (
    <ChatView
      chat={chat}
      models={props.models}
      taskModels={props.taskModels}
      bots={props.bots}
      skills={botSkills ?? props.skills}
      onRefreshSkills={() => {
        props.onRefreshSkills?.();
        void loadBotSkills();
      }}
      disabled={props.disabled}
      dockOpen={props.dockOpen}
      toolbar={props.toolbar}
      onInspectExecution={props.onInspectExecution}
      renderExecution={props.renderExecution}
      botChat={props}
    />
  );
}

const ICON_BTN =
  "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg";

/**
 * 打字机效果：把模型返回的增量按稳定节奏逐字铺开。
 * 网络分片往往一次给出一大段（甚至整段），直接渲染会「突然出现」；
 * 这里只在展示层做平滑追赶，不改变消息事实数据。
 */
function useTypewriter(text: string, animate: boolean) {
  const [shown, setShown] = useState(() => (animate ? "" : text));
  const shownRef = useRef(animate ? "" : text);
  const targetRef = useRef(text);
  targetRef.current = text;

  useEffect(() => {
    if (!animate) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const target = targetRef.current;
      const current = shownRef.current;
      if (!target.startsWith(current)) {
        // 内容被整体替换（重新生成 / 历史回填）：直接对齐，避免逐字回退
        shownRef.current = target;
        setShown(target);
      } else if (current.length < target.length) {
        const elapsed = Math.min(now - last, 100);
        last = now;
        const backlog = target.length - current.length;
        // 积压越多追赶越快：既保留打字机观感，也不会长时间落后于真实输出
        const cps = backlog > 400 ? 900 : backlog > 160 ? 520 : backlog > 40 ? 240 : 110;
        const step = Math.max(1, Math.round((cps * elapsed) / 1000));
        const next = target.slice(0, current.length + step);
        shownRef.current = next;
        setShown(next);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [animate]);

  return animate ? shown : text;
}

function ChatThinkingBlock({
  thinking,
  streaming,
  hasReply,
  turnStartedAt,
  thinkingDurationMs
}: {
  thinking: string;
  streaming: boolean;
  hasReply: boolean;
  turnStartedAt: number | null;
  thinkingDurationMs?: number;
}) {
  const waiting = streaming && !hasReply;
  if (!waiting && !thinking) return null;

  return (
    <div className="flex w-full flex-col gap-1.5">
      {thinking && (
        <ThinkingRow
          text={thinking}
          live={waiting}
          durationMs={waiting ? undefined : thinkingDurationMs}
          defaultOpen={false}
        />
      )}
      {waiting && (
        <WorkingIndicator
          label={thinking ? "正在思考" : "正在生成回复"}
          startedAt={turnStartedAt ?? undefined}
        />
      )}
    </div>
  );
}

/** 单条消息：用户侧柔和气泡（支持复制、编辑、撤回），助手侧直接平铺 Markdown 排版与复制操作 */
function ChatMessageItem({
  message,
  streaming,
  botId,
  projectPath,
  onEdit,
  onRecall
}: {
  message: ChatMessageView;
  streaming: boolean;
  botId?: string;
  /** 当前项目目录：AI 生成素材的落盘清单一律按它解析成可打开 / 可预览的卡片 */
  projectPath?: string;
  onEdit?: (messageId: number, newText: string, images: string[]) => Promise<void> | void;
  onRecall?: (messageId: number) => Promise<void> | void;
}) {
  const { lang } = useI18n();
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.content);
  const [busy, setBusy] = useState(false);
  const typing = message.role === "assistant" && message.id === -1 && streaming;
  const parsed = React.useMemo(
    () => (botId && message.role === "assistant" && !typing ? extractBotActionProposals(message.content) : null),
    [botId, message.role, message.content, typing]
  );
  const finalText = parsed ? parsed.cleanText : message.content;
  /**
   * 助手消息末尾的「已生成素材」落盘清单：正文里去掉清单文本（避免和卡片重复），
   * 由卡片呈现真实文件路径 + 缩略图 + 打开入口。流式输出途中不做替换，避免正文抖动。
   */
  const assetSplit = React.useMemo(
    () =>
      message.role === "assistant" && !typing
        ? parseGeneratedAssets(finalText)
        : { body: finalText, assets: [] as GeneratedAssetView[] },
    [message.role, typing, finalText]
  );
  const shown = useTypewriter(assetSplit.body, typing);

  if (message.role === "user" && isBotCreatedKickoff(message.content)) {
    return (
      <div className="flex w-full items-center justify-center py-1">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-subtle px-3 py-1 text-[11px] text-fg-muted">
          <Sparkles size={11} className="text-fg-faint" />
          <span>{lang === "en" ? "Bot created · First conversation" : "Bot 已创建 · 首次对话"}</span>
        </span>
      </div>
    );
  }

  if (message.role === "user") {
    const commitEdit = async () => {
      const next = editDraft.trim();
      if (!next || !onEdit) return;
      setBusy(true);
      try {
        await onEdit(message.id, next, message.images ?? []);
        setEditing(false);
      } finally {
        setBusy(false);
      }
    };

    return (
      <div className="group/user flex w-full flex-col items-end gap-1.5">
        {message.images && message.images.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1.5">
            {message.images.map((img, j) => (
              <img key={j} src={img} alt="附件图片" className="max-h-[140px] max-w-[180px] rounded-[10px] object-cover" />
            ))}
          </div>
        )}
        <DocumentCards files={message.attachments ?? []} alignEnd />
        {editing ? (
          <MessageEditor
            value={editDraft}
            onChange={setEditDraft}
            onCancel={() => setEditing(false)}
            onSave={() => void commitEdit()}
            busy={busy}
            saveLabel="保存并重发"
            hint="保存后将从这条消息重新生成，后续回复会被覆盖"
          />
        ) : (
          <>
            {shown && (
              <div className="max-w-[85%] rounded-[18px] bg-bubble px-4 py-2.5 text-[13.5px] leading-[1.65] break-words whitespace-pre-wrap text-fg">
                {shown}
              </div>
            )}
            <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover/user:opacity-100 focus-within:opacity-100">
              {shown && <CopyButton text={shown} className="h-6 px-1.5" label="复制" />}
              {onEdit && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditDraft(message.content);
                    setEditing(true);
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-fg-faint transition-colors hover:bg-hover hover:text-fg"
                  title="编辑并覆盖后续对话"
                >
                  <Pencil size={12} />
                  <span>编辑</span>
                </button>
              )}
              {onRecall && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onRecall(message.id)}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-fg-faint transition-colors hover:bg-hover hover:text-red"
                  title="撤回此条消息及后续回复"
                >
                  <Undo2 size={12} />
                  <span>撤回</span>
                </button>
              )}
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <AssistantReply
      body={shown}
      state={typing ? "streaming" : "final"}
      label={typing ? (shown ? (lang === "en" ? "Writing reply" : "正在撰写回复") : undefined) : undefined}
      copyText={finalText}
      codeCursor
      actions={botId && parsed && parsed.proposals.length > 0
        ? <BotActionCards botId={botId} proposals={parsed.proposals} />
        : undefined}
    >
      {message.images && message.images.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {message.images.map((img, j) => (
            <img key={j} src={img} alt="附件图片" className="max-h-[140px] max-w-[180px] rounded-[10px] object-cover" />
          ))}
        </div>
      ) : null}
      {!typing && <DocumentCards files={message.artifacts ?? []} />}
      {!typing && assetSplit.assets.length > 0 ? (
        <GeneratedAssetCards assets={assetSplit.assets} projectPath={projectPath} />
      ) : null}
    </AssistantReply>
  );
}

function ChatTaskCard({ task, projectPath, onOpen, onInspect, executionOpen, artifacts = [] }: {
  task: NonNullable<ChatMessageView["task"]>;
  artifacts?: AttachmentInfo[];
  /** 当前项目目录：任务结果里落盘的素材按它解析成可打开 / 可预览的卡片 */
  projectPath?: string;
  onOpen?: (taskId: string) => void;
  onInspect?: () => void;
  executionOpen?: boolean;
}) {
  const { t } = useI18n();
  const active = task.status === "queued" || task.status === "running";
  const { body: resultBody, assets: resultAssets } = parseGeneratedAssets(task.result ?? "");
  return (
    <div className="w-full rounded-xl bg-subtle/70 px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <GitBranch size={14} className="shrink-0 text-fg-muted" />
        <span className="font-medium text-fg">{t("botChat.workerTask")}</span>
        {active && <Loader2 size={12} className="animate-spin text-fg-muted" />}
        <span className={task.status === "waiting_approval" ? "text-amber" : "text-fg-muted"} aria-live="polite">
          {t(`botChat.status.${task.status}`)}
        </span>
        {onInspect && task.status !== "unknown" && (
          <button type="button" aria-expanded={executionOpen} className="ml-auto inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-fg hover:bg-hover"
            onClick={onInspect}>
            <Network size={13} aria-hidden /> {t("botChat.executionView")}
          </button>
        )}
        {onOpen && task.status !== "unknown" && (
          <button type="button" className="rounded-md px-2 py-1 text-fg hover:bg-hover" onClick={() => onOpen(task.id)}>
            {t(task.status === "waiting_approval" ? "botChat.reviewTask" : "botChat.openTask")}
          </button>
        )}
      </div>
      {(task.result || artifacts.length > 0) && (
        <div className="mt-3 pt-2.5">
          <AssistantReply body={resultBody} copyText={task.result} state={task.status === "completed" ? "final" : "partial"}
            label={t(task.status === "completed" ? "botChat.finalReply" : "botChat.partialReply")}>
            <DocumentCards files={artifacts} />
            {resultAssets.length > 0 ? (
              <GeneratedAssetCards assets={resultAssets} projectPath={projectPath} variant="compact" />
            ) : null}
          </AssistantReply>
        </div>
      )}
    </div>
  );
}

/** 多轮对话视图：会话管理（新建 / 切换 / 重命名 / 删除）+ 流式消息 + 图片识图 */
export function ChatView({ chat, models, taskModels, experts = [], bots = [], skills = [], onRefreshSkills, disabled, dockOpen, toolbar, workspacePath, botChat, onInspectExecution, renderExecution }: ChatViewProps & { botChat?: BotChatProps }) {
  const draftKey = botChat?.bot.id
    ? `bot:${botChat.bot.id}:${chat.activeId ?? "new"}`
    : `chat:${chat.activeId ?? "new"}`;
  const [draft, setDraftState] = useState(() => loadDraft(draftKey));
  const setDraft = React.useCallback(
    (next: React.SetStateAction<string>) => {
      setDraftState((prev) => {
        const value = typeof next === "function" ? next(prev) : next;
        saveDraft(draftKey, value);
        return value;
      });
    },
    [draftKey]
  );
  useEffect(() => {
    setDraftState(loadDraft(draftKey));
  }, [draftKey]);
  /**
   * 待发送图片按会话草稿隔离（与文本草稿共用 draftKey）：
   * 在新对话上传的图片不会串到老对话的输入框；切回原会话仍能看到自己未发送的图片。
   */
  const [fileDrafts, setFileDrafts] = useState<Record<string, ComposerAttachment[]>>({});
  const [attaching, setAttaching] = useState(false);
  const attachmentInFlight = useRef(false);
  const [attachmentErrors, setAttachmentErrors] = useState<Record<string, string>>({});
  const attachments = fileDrafts[draftKey] ?? EMPTY_FILES;
  const imageData = attachments.flatMap((item) => isImageAttachment(item) && item.dataURL ? [item.dataURL] : []);
  const writeFiles = React.useCallback((key: string, updater: React.SetStateAction<ComposerAttachment[]>) => {
    setFileDrafts((prev) => {
      const current = prev[key] ?? EMPTY_FILES;
      const next = typeof updater === "function" ? updater(current) : updater;
      if (next === current) return prev;
      if (next.length === 0) {
        if (!(key in prev)) return prev;
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: next };
    });
  }, []);
  const setFiles = React.useCallback(
    (updater: React.SetStateAction<ComposerAttachment[]>) => writeFiles(draftKey, updater),
    [writeFiles, draftKey]
  );
  const [modelId, setModelId] = useState("");
  const [switchingModel, setSwitchingModel] = useState(false);
  const [modelChangeError, setModelChangeError] = useState<string | null>(null);
  const [boundExpertId, setBoundExpertId] = useState("");
  const [turnBotId, setTurnBotId] = useState("");
  const [turnSkillIds, setTurnSkillIds] = useState<string[]>([]);
  const [expertQuery, setExpertQuery] = useState("");
  const [summonTrigger, setSummonTrigger] = useState<SummonTriggerMatch | null>(null);
  const [summonIndex, setSummonIndex] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [taskMode, setTaskMode] = useState(false);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>("default");
  const [cloudExpanded, setCloudExpanded] = useState(true);
  const { t, lang } = useI18n();
  const isEn = lang === "en";
  const { prefs } = usePrefs();
  const sendShortcut = prefs.sendShortcut;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // 主对话栏被 CSS hidden 收起（打开 Bot 对话 / 工具面板）后重新可见时，按离开前的锚点恢复滚动位置
  const { ref: scrollRef } = useScrollAnchor<HTMLDivElement>({ key: "chat-view" });
  const bot = botChat?.bot;
  const visible = botChat?.visible ?? true;
  const projectPath = selectedProject ?? bot?.projectPath ?? "";
  // AI 生成素材落盘的目标项目：Bot 与任务模式用选中的项目，普通对话回退到当前打开的项目目录
  const assetProjectPath = projectPath || workspacePath || "";
  const working = chat.streaming || chat.dispatching;
  // 流式回复期间仍允许普通对话输入并自动进入等待发送队列，不锁死输入框
  const composerDisabled = disabled || chat.dispatching || (taskMode && chat.streaming) || switchingModel || chat.loadingHistory || bot?.enabled === false;

  // 云端其他设备会话（只读）：Bot 对话不展示，避免与 Bot 会话列表混淆。
  const cloudLinked = !bot && chat.cloudSync.status?.linked === true;
  const cloud = useCloudHistory(
    !disabled && cloudLinked && chat.cloudSync.supported !== false,
    chat.cloudSync.accountId ?? null,
    chat.cloudSync.localDeviceId
  );
  const viewingCloudId = cloud.selectedId;
  const viewingCloud = viewingCloudId ? cloud.allItems.find((item) => item.id === viewingCloudId) : null;
  const showingCloud = Boolean(viewingCloudId);
  const [execution, setExecution] = useState<{ sessionId: string; taskId: string; open: boolean } | null>(null);
  const executionSessionId = execution?.sessionId;
  useEffect(() => {
    if (executionSessionId && (executionSessionId !== chat.activeId || showingCloud || botChat?.visible === false)) {
      setExecution(null);
    }
  }, [chat.activeId, executionSessionId, showingCloud, botChat?.visible]);
  const executionMessage = !showingCloud && execution?.sessionId === chat.activeId
    ? chat.messages.find((item) => item.task?.id === execution.taskId && item.task.status !== "unknown")
    : undefined;
  const closeExecution = () => setExecution((previous) => previous ? { ...previous, open: false } : previous);
  const toggleExecution = (message: ChatMessageView) => {
    if (!message.task || message.task.status === "unknown" || !chat.activeId) return;
    if (executionMessage?.task?.id === message.task.id && execution?.open) {
      closeExecution();
      return;
    }
    onInspectExecution?.(message.task.id);
    setExecution({ sessionId: chat.activeId, taskId: message.task.id, open: true });
  };
  const cloudMessages: ChatMessageView[] = cloud.messages.map((message) => ({
    id: message.createdAt,
    sessionId: viewingCloudId ?? "",
    role: message.role === "user" ? "user" : "assistant",
    content: message.content,
    createdAt: message.createdAt
  }));

  /** 已配通道的逻辑模型 id；引擎没给任务模型池时不做判断（老引擎） */
  const activated = React.useMemo(() => {
    if (!taskModels) return null;
    return new Set(
      taskModels
        .filter((model) => !model.id.startsWith("pending:") && model.logicalModelId)
        .map((model) => model.logicalModelId as string)
    );
  }, [taskModels]);

  // 云端只读会话首次打开时跟随到底部；加载更早消息（向前插入）不强制滚动到底部。
  const cloudScrolledIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!viewingCloudId) {
      cloudScrolledIdRef.current = null;
      return;
    }
    if (!cloud.messagesLoading && cloud.messages.length > 0 && cloudScrolledIdRef.current !== viewingCloudId) {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      cloudScrolledIdRef.current = viewingCloudId;
    }
  }, [cloud.messages.length, cloud.messagesLoading, viewingCloudId]);

  /**
   * 贴底跟随 + 「N 条新消息 / 回到最新消息」悬浮按钮（Codex 风格）：
   * 用户在底部时新内容（含流式逐字铺开）自动跟随；上滑离开底部后不再拽回，
   * 改为累计未读条数并浮出按钮，点击后平滑回到最新消息。
   * 只读云端会话不启用（沿用上面按会话首次加载贴底的逻辑）。
   */
  const jump = useJumpToLatest({
    ref: scrollRef,
    enabled: !showingCloud,
    count: showingCloud ? cloudMessages.length : chat.messages.length,
    streaming: !showingCloud && chat.streaming,
    followKey: `${showingCloud ? 1 : 0}:${chat.streaming ? 1 : 0}:${chat.compacting ? 1 : 0}:${chat.thinking ? 1 : 0}`,
    resetKey: showingCloud ? `cloud:${viewingCloudId}` : `chat:${chat.activeId}`
  });

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  // 语音输入：热键识别结果注入当前输入框（别的输入框有焦点时不抢）
  useEffect(() => {
    if (!visible) return;
    const onVoice = (event: Event) => {
      const text = (event as CustomEvent<{ text?: string }>).detail?.text;
      if (!text) return;
      const active = document.activeElement;
      const focusedHere = active === textareaRef.current;
      const otherInput =
        !focusedHere && active instanceof HTMLElement && (active.tagName === "TEXTAREA" || active.tagName === "INPUT");
      if (otherInput) return;
      setDraft((prev) => (prev ? `${prev} ${text}` : text));
    };
    window.addEventListener("myagent:voice-text", onVoice);
    return () => window.removeEventListener("myagent:voice-text", onVoice);
  }, [visible]);

  const attachFiles = async (files: File[]) => {
    if (composerDisabled || attachmentInFlight.current || !files.length) return;
    attachmentInFlight.current = true;
    setAttaching(true);
    const targetKey = draftKey;
    setAttachmentErrors((prev) => ({ ...prev, [targetKey]: "" }));
    try {
      const errors = await prepareComposerFiles(files, attachments.length, async (file) => {
        if (!taskMode && isImageAttachment(file)) return file; // 保持历史对话的 dataURL 图像协议
        const info = await daemonRpc.request<AttachmentInfo>("attachment.upload", { name: file.name, mimeType: file.mimeType, data: file.dataURL });
        return { ...info, kind: file.kind, dataURL: file.kind === "image" ? file.dataURL : undefined };
      }, (file) => writeFiles(targetKey, (prev) => [...prev, file]));
      if (errors.length) setAttachmentErrors((prev) => ({ ...prev, [targetKey]: errors.join(" ") }));
    } finally {
      attachmentInFlight.current = false;
      setAttaching(false);
    }
  };

  const summonSkills = summonTrigger?.trigger === "/" ? rankSummonSkills(skills, summonTrigger.query) : [];
  const summonBots = summonTrigger?.trigger === "@" ? rankSummonBots(bots, summonTrigger.query) : [];
  const summonCount = summonTrigger?.trigger === "/" ? summonSkills.length : summonBots.length;
  const boundExpert = !bot && boundExpertId ? experts.find((x) => x.id === boundExpertId) : undefined;
  const turnBot = turnBotId ? bots.find((x) => x.id === turnBotId) : undefined;
  const turnSkills = turnSkillIds
    .map((id) => skills.find((s) => s.id === id))
    .filter((s): s is LocalSkillView => Boolean(s));
  const expertGroups = groupExpertsByDomain(filterExperts(experts, expertQuery));

  useEffect(() => {
    setSummonIndex(0);
  }, [summonTrigger?.trigger, summonTrigger?.query]);

  const syncSummonTrigger = (nextText: string, caret: number | null | undefined) => {
    if (caret == null) {
      setSummonTrigger(null);
      return;
    }
    setSummonTrigger(detectSummonTrigger(nextText, caret));
  };

  const applySummonSkill = (skill: LocalSkillView) => {
    if (!summonTrigger) return;
    const stripped = stripSummonTrigger(draft, summonTrigger);
    setDraft(stripped.text);
    setTurnSkillIds((prev) => (prev.includes(skill.id) ? prev : [...prev, skill.id]));
    setSummonTrigger(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(stripped.caret, stripped.caret);
      }
    });
  };

  const applySummonBot = (pickedBot: BotInfo) => {
    if (!summonTrigger) return;
    const stripped = stripSummonTrigger(draft, summonTrigger);
    setDraft(stripped.text);
    setTurnBotId(pickedBot.id);
    setSummonTrigger(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(stripped.caret, stripped.caret);
      }
    });
  };

  const hasContent = draft.trim().length > 0 || attachments.length > 0;
  const canSend = !composerDisabled && !attaching && hasContent && (!taskMode || Boolean(projectPath));

  const chosenModel = bot ? (bot.preferredModelId ?? "") : modelId;

  useEffect(() => {
    setModelChangeError(null);
  }, [chat.activeId]);

  const submit = async () => {
    if (!canSend) return;
    setModelChangeError(null);
    const inline = resolveInlineSummons(draft, { bots, skills });
    const effectiveBotId = turnBotId || inline.bot?.id || undefined;
    const effectiveSkillIds = [...new Set([...turnSkillIds, ...inline.skills.map((skill) => skill.id)])];
    const effectiveExpertId = !bot ? (boundExpertId || undefined) : undefined;
    const textToSend = (inline.bot || inline.skills.length > 0 ? inline.cleanedText : draft).trim()
      || (attachments.length ? "请阅读并分析附件，概括主要内容与关键发现。" : "");
    const documents: AttachmentInfo[] = attachments.filter((file) => !isImageAttachment(file)).map((file) => ({
      id: file.id, name: file.name, mimeType: file.mimeType ?? "application/octet-stream",
      size: file.size ?? 0, createdAt: file.createdAt ?? Date.now(), kind: "document"
    }));
    const accepted = taskMode
      ? await chat.dispatch(textToSend, projectPath, effectiveSkillIds, attachments.map((file) => file.id))
      : await chat.send(
          textToSend,
          imageData,
          chosenModel,
          effectiveExpertId,
          { attachments: documents, summonedBotId: effectiveBotId, skillIds: effectiveSkillIds, projectPath: assetProjectPath || undefined }
        );
    if (accepted) {
      clearDraft(draftKey);
      setDraftState((current) => current === draft ? "" : current);
      setFiles((current) => current === attachments ? [] : current);
      setTurnBotId("");
      setTurnSkillIds([]);
      setSummonTrigger(null);
      // 自己发出消息后回到最新消息（即使用户此前上滑在看历史）
      jump.jumpToLatest("auto");
    }
  };

  const localChoice = taskModels?.find((m) => m.source === "local" && m.logicalModelId === chosenModel);
  const modelLabel = chosenModel
    ? (localChoice?.displayName ?? models.find((m) => m.id === chosenModel)?.displayName ?? chosenModel)
    : (bot ? (isEn ? "Chat default" : "聊天默认") : t("botChat.autoModel"));

  const handleBotModelChange = async (nextId: string) => {
    if (!bot || !botChat?.onUpdateBotModel || switchingModel) return;
    setModelChangeError(null);
    if ((nextId || "") === chosenModel) return;
    setSwitchingModel(true);
    try {
      await botChat.onUpdateBotModel(bot.id, nextId || null);
    } catch (err) {
      setModelChangeError(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchingModel(false);
    }
  };

  const lastMessage = chat.messages.at(-1);
  const retryableUserMessage = lastMessage?.role === "user" ? lastMessage : null;

  const retryLastUserMessage = () => {
    if (!retryableUserMessage || composerDisabled) return;
    setModelChangeError(null);
    void chat.send(
      retryableUserMessage.content,
      retryableUserMessage.images ?? [],
      chosenModel || undefined,
      undefined,
      { retry: true, attachments: retryableUserMessage.attachments, projectPath: assetProjectPath || undefined }
    );
  };

  const activeSessionTitle = chat.sessions.find((s) => s.id === chat.activeId)?.title || (isEn ? "Main chat" : "主聊天");
  const isOnlyKickoffFailed = Boolean(bot) && !working && chat.messages.length > 0 &&
    chat.messages.every((m) => m.role === "user" && isBotCreatedKickoff(m.content));
  const kickoffError = isOnlyKickoffFailed
    ? chat.error || (isEn ? "No reply yet. Retry the first message." : "首次对话尚未收到回复，可以重试。")
    : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 bg-surface">
      {!bot && (
      <div className={`flex shrink-0 flex-col bg-sidebar ${dockOpen ? "w-[132px]" : "w-[230px] max-[900px]:w-[180px]"}`}>
        <button
          type="button"
          className="mx-2.5 mt-2.5 flex items-center justify-center gap-1.5 rounded-full bg-accent px-3 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
          onClick={() => {
            cloud.closeConversation();
            chat.newSession();
            // 全新会话不继承上一个「新对话」草稿里未发送的图片
            writeFiles("chat:new", []);
            setBoundExpertId("");
            setTurnBotId("");
            setTurnSkillIds([]);
            setSummonTrigger(null);
          }}
          disabled={working}
        >
          <Plus size={13} />
          {t("botChat.newChat")}
        </button>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-2.5">
          {chat.sessions.length === 0 && <div className="px-2 py-1.5 text-xs leading-[1.7] text-fg-faint">{t("botChat.noChats")}</div>}
          {chat.sessions.map((s) => (
            <div
              key={s.id}
              className={`group flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] ${
                !showingCloud && s.id === chat.activeId ? "bg-hover font-semibold text-fg" : "text-fg hover:bg-hover"
              }`}
            >
              {editingId === s.id ? (
                <input
                  className="oc-field min-w-0 flex-1 rounded-lg px-2 py-1 text-xs font-normal text-fg"
                  autoFocus
                  value={editDraft}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={async (e) => {
                    if (e.key === "Enter" && editDraft.trim()) {
                      await chat.renameSession(s.id, editDraft.trim());
                      setEditingId(null);
                    }
                    if (e.key === "Escape") setEditingId(null);
                  }}
                />
              ) : (
                <>
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded text-left"
                    aria-current={chat.activeId === s.id ? "true" : undefined}
                    disabled={working}
                    onClick={() => {
                      cloud.closeConversation();
                      chat.selectSession(s.id);
                    }}
                  >
                    <MessageSquare size={12} className="shrink-0 text-fg-faint" />
                    <span className="min-w-0 flex-1 truncate" title={s.title}>{s.title}</span>
                    <span className="shrink-0 text-[11px] font-normal text-fg-faint group-focus-within:hidden group-hover:hidden">{relativeTime(s.updatedAt)}</span>
                  </button>
                  <span className="hidden shrink-0 gap-0.5 group-focus-within:flex group-hover:flex">
                    <button
                      type="button"
                      className={ICON_BTN}
                      title="重命名"
                      disabled={working}
                      onClick={() => {
                        setEditingId(s.id);
                        setEditDraft(s.title);
                      }}
                    >
                      <Pencil size={11} />
                    </button>
                    <button
                      type="button"
                      className={ICON_BTN}
                      title="归档会话"
                      disabled={working}
                      onClick={() => void chat.archiveSession(s.id)}
                    >
                      <Archive size={11} />
                    </button>
                    <button type="button" className={ICON_BTN} title="删除会话" disabled={working} onClick={() => void chat.deleteSession(s.id)}>
                      <Trash2 size={11} />
                    </button>
                  </span>
                </>
              )}
            </div>
          ))}

          {cloudLinked && chat.cloudSync.supported !== false && cloud.available !== false && (
            <div className="mt-4 pt-1">
              <div className="flex items-center gap-1 px-1">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-1 text-[11px] font-medium text-fg-faint hover:text-fg"
                  onClick={() => setCloudExpanded((value) => !value)}
                  title={t("chat.cloudOtherHint")}
                >
                  {cloudExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  <Cloud size={11} />
                  <span className="truncate">{t("chat.cloudOtherDevices")}</span>
                </button>
                <button
                  type="button"
                  className={ICON_BTN}
                  title={t("common.refresh")}
                  onClick={() => void cloud.refresh()}
                  disabled={cloud.loading}
                >
                  <RefreshCw size={11} className={cloud.loading ? "animate-spin" : ""} />
                </button>
              </div>

              {cloudExpanded && (
                <div className="mt-0.5">
                  {cloud.loading && cloud.items.length === 0 && (
                    <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11px] text-fg-faint">
                      <Loader2 size={11} className="animate-spin" />
                      {t("common.loading")}
                    </div>
                  )}
                  {!cloud.loading && cloud.items.length === 0 && !cloud.error && (
                    <div className="px-2 py-1.5 text-[11px] leading-[1.6] text-fg-faint">{t("chat.cloudEmpty")}</div>
                  )}
                  {cloud.items.map((conversation) => (
                    <button
                      key={conversation.id}
                      type="button"
                      className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-[12px] ${
                        conversation.id === viewingCloudId
                          ? "bg-hover font-semibold text-fg"
                          : "text-fg-muted hover:bg-hover hover:text-fg"
                      }`}
                      onClick={() => void cloud.openConversation(conversation.id)}
                      title={`${conversation.deviceName || t("chat.cloudOtherDevice")} · ${t("chat.cloudReadOnly")}`}
                    >
                      <Cloud size={11} className="shrink-0 text-fg-faint" />
                      <span className="min-w-0 flex-1 truncate">{conversation.title || t("chat.untitled")}</span>
                      <span className="shrink-0 text-[10px] font-normal text-fg-faint">
                        {conversation.deviceName || relativeTime(conversation.updatedAt)}
                      </span>
                    </button>
                  ))}
                  {cloud.error && (
                    <div className="px-2 py-1 text-[10.5px] leading-[1.5] text-red" title={cloud.error}>
                      {cloud.error}
                    </div>
                  )}
                  {cloud.hasMore && (
                    <button
                      type="button"
                      className="w-full rounded px-2 py-1 text-[11px] text-fg-faint hover:bg-hover hover:text-fg disabled:opacity-50"
                      disabled={cloud.loadingMore}
                      onClick={() => void cloud.loadMore()}
                    >
                      {cloud.loadingMore ? t("common.loading") : t("chat.cloudLoadMore")}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {chat.cloudSync.supported !== null && (
          <div
            className="flex shrink-0 items-center gap-1.5 px-3 py-2 text-[10.5px] text-fg-faint"
            title={chat.cloudSync.error
              ? `${t(`chat.sync.${chat.cloudSync.phase}`)} · ${chat.cloudSync.error}`
              : chat.cloudSync.status?.lastSuccessAt
                ? t(`chat.sync.${chat.cloudSync.phase}`)
                : undefined}
          >
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                chat.cloudSync.phase === "failed"
                  ? "bg-red"
                  : chat.cloudSync.phase === "synced"
                    ? "bg-green"
                    : chat.cloudSync.phase === "syncing"
                      ? "animate-pulse bg-accent"
                      : "bg-fg-faint"
              }`}
            />
            <span className="shrink-0">{t(`chat.sync.${chat.cloudSync.phase}`)}</span>
            {chat.cloudSync.phase === "failed" && chat.cloudSync.error && (
              <span className="min-w-0 flex-1 truncate text-red/80">{chat.cloudSync.error}</span>
            )}
            <span className="flex-1" />
            {chat.cloudSync.phase !== "local" && (
              <button
                type="button"
                className="shrink-0 rounded px-1 hover:bg-hover hover:text-fg disabled:opacity-40"
                onClick={() => void chat.cloudSync.syncNow()}
                disabled={chat.cloudSync.phase === "syncing"}
              >
                {t("chat.syncNow")}
              </button>
            )}
          </div>
        )}
      </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        {botChat && bot && (
          <header className="flex h-[48px] shrink-0 items-center gap-2 px-3.5">
            {/* Orca 风格会话胶囊 + 历史会话切换 + 新建聊天 */}
            <div className="relative flex items-center gap-1">
              <button
                type="button"
                onClick={() => setSessionsOpen((v) => !v)}
                className="inline-flex h-7 max-w-[200px] items-center gap-1.5 rounded-lg bg-subtle px-2.5 text-[12px] font-medium text-fg transition-colors hover:bg-hover"
              >
                <BotAvatar avatar={bot.avatar} size="xs" />
                <span className="truncate">{activeSessionTitle}</span>
                {chat.sessions.length > 0 && <ChevronDown size={12} className="shrink-0 text-fg-faint" />}
              </button>
              <button
                type="button"
                disabled={working}
                onClick={() => {
                  chat.newSession();
                  setSessionsOpen(false);
                }}
                title={t("botChat.newChat")}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40"
              >
                <Plus size={14} />
              </button>

              {sessionsOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setSessionsOpen(false)} />
                  <div className="absolute top-[calc(100%+6px)] left-0 z-50 w-[256px] oc-popover rounded-2xl p-1.5">
                    <div className="mb-1 flex items-center justify-between px-2 py-1 text-[11px] font-medium text-fg-faint">
                      <span>{isEn ? "Conversations" : "历史对话"}</span>
                      <button
                        type="button"
                        onClick={() => {
                          chat.newSession();
                          setSessionsOpen(false);
                        }}
                        className="text-fg-muted hover:text-fg"
                      >
                        + {isEn ? "New" : "新建"}
                      </button>
                    </div>
                    <div className="max-h-[260px] space-y-0.5 overflow-y-auto">
                      {chat.sessions.length === 0 ? (
                        <div className="px-2 py-4 text-center text-[11.5px] text-fg-faint">{t("botChat.noChats")}</div>
                      ) : (
                        chat.sessions.map((s) => (
                          <div
                            key={s.id}
                            className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-[12px] ${
                              s.id === chat.activeId ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                            }`}
                          >
                            <button
                              type="button"
                              disabled={working}
                              onClick={() => {
                                chat.selectSession(s.id);
                                setSessionsOpen(false);
                              }}
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                            >
                              <MessageSquare size={11} className="shrink-0 opacity-60" />
                              <span className="truncate">{s.title}</span>
                            </button>
                            <button
                              type="button"
                              title="删除会话"
                              disabled={working}
                              onClick={() => void chat.deleteSession(s.id)}
                              className="hidden h-5 w-5 shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-red group-hover:flex"
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="flex-1" />
            {!bot.enabled && <span className="shrink-0 rounded-full bg-amber-bg px-2 py-0.5 text-[11px] text-amber">{t("botChat.paused")}</span>}
            <button
              type="button"
              className="flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-[12px] text-fg-muted hover:bg-hover hover:text-fg"
              onClick={botChat.onManage}
              title={t("botChat.settings")}
            >
              <Settings2 size={13} />
              <span className="hidden sm:inline">{t("botChat.settings")}</span>
            </button>
            <button
              type="button"
              onClick={() => setInspectorOpen((v) => !v)}
              title={isEn ? "Toggle Bot inspector" : "展开/收起右侧 Bot 主页"}
              className={`hidden h-7 w-7 items-center justify-center rounded-lg transition-colors ${dockOpen ? "" : "xl:flex"} ${
                inspectorOpen ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <PanelRight size={14} />
            </button>
            {toolbar}
          </header>
        )}
        {!bot && toolbar && (
          <header className="flex h-[48px] shrink-0 items-center justify-end gap-2 px-3.5">{toolbar}</header>
        )}
        <div className="relative flex min-h-0 flex-1 flex-col">
        <div className={`${chatScrollColumn(dockOpen)} flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 pt-6 pb-3`} ref={scrollRef}>
          {showingCloud && (
            <div className="flex w-full shrink-0 flex-wrap items-center gap-2 rounded-xl bg-subtle px-3.5 py-2 text-[11.5px] text-fg-muted">
              <Cloud size={13} className="shrink-0 text-fg-faint" />
              <span className="font-medium text-fg">{viewingCloud?.title || t("chat.cloudHistory")}</span>
              <span className="text-fg-faint">
                {viewingCloud?.deviceName || t("chat.cloudOtherDevice")} · {t("chat.cloudReadOnly")}
              </span>
              <span className="flex-1" />
              <button
                type="button"
                className="rounded px-1.5 py-0.5 hover:bg-hover hover:text-fg"
                onClick={cloud.closeConversation}
              >
                {t("chat.backToLocal")}
              </button>
            </div>
          )}
          {showingCloud && cloud.hasMoreMessages && (
            <div className="w-full text-center">
              <button
                type="button"
                className="rounded-full bg-subtle px-3 py-1 text-[11.5px] text-fg-muted hover:bg-hover disabled:opacity-50"
                disabled={cloud.olderLoading}
                onClick={() => void cloud.loadOlderMessages()}
              >
                {cloud.olderLoading ? t("common.loading") : t("chat.cloudLoadEarlier")}
              </button>
            </div>
          )}
          {showingCloud && cloud.messagesLoading && (
            <div className="m-auto flex flex-col items-center gap-2 text-center text-fg-faint">
              <Loader2 size={20} className="animate-spin" />
            </div>
          )}
          {showingCloud && !cloud.messagesLoading && cloudMessages.length === 0 && !cloud.messagesError && (
            <div className="m-auto flex flex-col items-center gap-2 text-center text-fg-faint">
              <Cloud size={26} />
              <h2 className="m-0 text-[19px] font-semibold text-fg">{t("chat.cloudNoMessages")}</h2>
            </div>
          )}
          {showingCloud && cloudMessages.map((message, index) => (
            <ChatMessageItem key={`cloud_${message.id}_${index}`} message={message} streaming={false} />
          ))}
          {showingCloud && cloud.messagesError && (
            <div className="w-full rounded-xl bg-red-bg px-3.5 py-2 text-[12.5px] text-red">
              {cloud.messagesError}
            </div>
          )}
          {!showingCloud && (chat.messages.length === 0 || isOnlyKickoffFailed) && !chat.loadingHistory && (
            <div className="m-auto flex w-full max-w-[440px] flex-col items-center gap-3 py-6 text-center">
              {bot ? (
                <BotAvatar avatar={bot.avatar} size="2xl" state={working ? "working" : "idle"} />
              ) : (
                <MessageSquare size={26} className="text-fg-faint" />
              )}
              <div>
                <h2 className="m-0 text-[21px] font-semibold tracking-tight text-fg">
                  {bot ? bot.name : "开始对话"}
                </h2>
                <p className="mt-1 text-[12.5px] leading-relaxed text-fg-muted">
                  {bot
                    ? (bot.persona || (isEn ? `Powered by ${modelLabel}` : `由 ${modelLabel} 驱动`))
                    : "多轮上下文由本机引擎持久化，可随时续聊；粘贴截图即可识图问答。"}
                </p>
              </div>

              {/* 仅首次对话异常时展示简洁重试条，常规空态不堆砌引导卡片 */}
              {bot && kickoffError && (
                <div className="mt-2 w-full rounded-2xl bg-subtle px-4 py-3.5 text-left">
                  <div className="flex items-start gap-2.5 text-[12.5px]">
                    <AlertCircle size={15} className="mt-0.5 shrink-0 text-red" />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-red">
                        {isEn ? "First conversation incomplete" : "首次对话未完成"}
                      </div>
                      <p className="mt-1 text-[11.5px] leading-5 break-words text-fg-muted">
                        {kickoffError}
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <BotModelSelector
                      value={chosenModel}
                      models={models}
                      taskModels={taskModels}
                      autoImportOnSelect
                      disabled={composerDisabled}
                      onChange={(nextId) => void handleBotModelChange(nextId)}
                      variant="compact"
                      className="bg-surface"
                    />
                    <button
                      type="button"
                      onClick={retryLastUserMessage}
                      disabled={composerDisabled}
                      className="inline-flex h-7 items-center gap-1.5 rounded-full bg-accent px-3 text-[12px] font-medium text-accent-contrast transition-opacity hover:opacity-90 disabled:opacity-50"
                    >
                      <RotateCcw size={12} />
                      <span>{isEn ? "Retry" : "重试"}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
          {!showingCloud && chat.loadingHistory && (
            <div className="m-auto flex flex-col items-center gap-2 text-center text-fg-faint">
              <Loader2 size={20} className="animate-spin" />
            </div>
          )}
          {!showingCloud && !isOnlyKickoffFailed && chat.messages.map((message, index) => {
            const isLatestAssistant =
              index === chat.messages.length - 1 && message.role === "assistant";
            return message.task ? (
              <ChatTaskCard
                key={message.id}
                task={message.task}
                artifacts={message.artifacts}
                projectPath={assetProjectPath || undefined}
                onOpen={botChat?.onOpenTask}
                onInspect={renderExecution ? () => toggleExecution(message) : undefined}
                executionOpen={Boolean(execution?.open && executionMessage?.task?.id === message.task.id)}
              />
            ) : (
              <React.Fragment key={`${message.id}_${index}`}>
                {isLatestAssistant && !chat.compacting && (chat.thinking || (chat.streaming && !message.content)) && (
                  <ChatThinkingBlock
                    thinking={chat.thinking}
                    streaming={chat.streaming}
                    hasReply={Boolean(message.content)}
                    turnStartedAt={chat.turnStartedAt}
                    thinkingDurationMs={chat.thinkingDurationMs}
                  />
                )}
                <ChatMessageItem
                  message={message}
                  streaming={chat.streaming}
                  botId={botChat?.bot.id}
                  projectPath={assetProjectPath || undefined}
                  onEdit={
                    !showingCloud
                      ? async (messageId, newText, imgs) => {
                          const effectiveExpertId = !bot ? (boundExpertId || undefined) : undefined;
                          await chat.editMessage(messageId, newText, imgs, chosenModel, effectiveExpertId, {
                            attachments: message.attachments, projectPath: assetProjectPath || undefined
                          });
                        }
                      : undefined
                  }
                  onRecall={!showingCloud ? (messageId) => chat.recallMessage(messageId) : undefined}
                />
              </React.Fragment>
            );
          })}
          {!showingCloud && chat.compacting && <WorkingIndicator label={COMPACTING_LABEL} />}
          {!showingCloud && !chat.compacting && chat.streaming && chat.messages.at(-1)?.role !== "assistant" && (
            <ChatThinkingBlock
              thinking={chat.thinking}
              streaming={chat.streaming}
              hasReply={false}
              turnStartedAt={chat.turnStartedAt}
              thinkingDurationMs={chat.thinkingDurationMs}
            />
          )}
          {!showingCloud && chat.error && !isOnlyKickoffFailed && (
            <div role="alert" className="flex w-full flex-wrap items-center justify-between gap-2 rounded-xl bg-red-bg px-3.5 py-2.5 text-[12.5px] text-red">
              <span className="min-w-0 flex-1 break-words">{chat.error}</span>
              {bot && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <BotModelSelector
                    value={chosenModel}
                    models={models}
                    taskModels={taskModels}
                    autoImportOnSelect
                    disabled={composerDisabled}
                    onChange={(nextId) => void handleBotModelChange(nextId)}
                    variant="compact"
                    align="right"
                    className="bg-surface text-fg"
                  />
                  {retryableUserMessage && (
                    <button
                      type="button"
                      onClick={retryLastUserMessage}
                      disabled={composerDisabled}
                      className="inline-flex h-7 items-center gap-1 rounded-full bg-surface px-2.5 text-[11.5px] font-medium text-fg hover:bg-hover disabled:opacity-50"
                    >
                      <RotateCcw size={11} />
                      <span>{isEn ? "Retry" : "重试"}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
          {executionMessage && renderExecution?.(executionMessage, Boolean(execution?.open), closeExecution)}
          <JumpToLatestButton
            visible={jump.visible}
            unread={jump.unread}
            onClick={() => jump.jumpToLatest()}
          />
        </div>

        {modelChangeError && (
          <div role="alert" className={`mx-auto flex w-[calc(100%-40px)] items-center gap-2 text-xs text-red ${chatColumnMax(dockOpen)}`}>
            <span className="min-w-0 flex-1 break-words">
              {isEn ? `Could not switch models. Still using ${modelLabel}. ` : `切换失败，仍使用 ${modelLabel}。`}{modelChangeError}
            </span>
            <button type="button" aria-label={isEn ? "Dismiss" : "关闭"} onClick={() => setModelChangeError(null)}><X size={14} /></button>
          </div>
        )}
        {!showingCloud && chat.queuedMessages.length > 0 && (
          <div className={`mx-auto mt-1 w-[calc(100%-40px)] ${chatColumnMax(dockOpen)}`}>
            <WaitingQueueBar
              items={chat.queuedMessages.map((q) => ({ id: q.id, text: q.text, imageCount: q.images.length, attachmentCount: q.options?.attachments?.length }))}
              onUpdate={(id, newText) => chat.updateQueuedMessage(id, newText)}
              onDelete={(id) => chat.removeQueuedMessage(id)}
              onSendNow={(id) => chat.sendQueuedNow(id)}
              className="mb-0"
            />
          </div>
        )}
        {showingCloud ? (
          <div className={`mx-auto mt-2 mb-4 flex w-[calc(100%-40px)] items-center justify-center gap-2 rounded-[18px] bg-subtle px-4 py-3 text-center text-[12px] text-fg-faint ${chatColumnMax(dockOpen)}`}>
            <Cloud size={14} className="shrink-0" />
            {t("chat.cloudComposerHint")}
          </div>
        ) : (
        <div
          className={`relative mx-auto mt-2 mb-4 w-[calc(100%-40px)] rounded-[22px] px-3.5 pt-3 pb-2.5 oc-field ${chatColumnMax(dockOpen)} ${
            dragOver ? "ring-1 ring-accent" : ""
          }`}
          onDragOver={(e) => {
            if (!composerDisabled && !attaching && e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            void attachFiles(Array.from(e.dataTransfer.files));
          }}
        >
          {(attachments.length > 0 || attaching) && (
            <div className="flex flex-wrap gap-1.5 pb-2">
              {attachments.map((file) => {
                const remove = () => setFiles((prev) => prev.filter((item) => item.id !== file.id));
                return isImageAttachment(file) ? (
                  <span className="relative inline-flex h-[52px] w-[52px] items-center justify-center overflow-hidden rounded-lg bg-hover"
                    key={file.id} title={file.name}>
                    <img src={file.dataURL} alt={file.name} className="h-full w-full object-cover" />
                    <button type="button" className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/60 text-white"
                      aria-label={`移除附件 ${file.name}`} onClick={remove}><X size={10} /></button>
                  </span>
                ) : <DocumentDraftChip file={file} key={file.id} onRemove={remove} />;
              })}
              {attaching && <span role="status" aria-label="正在上传附件" className="inline-flex h-[52px] w-[52px] items-center justify-center rounded-lg bg-hover text-fg-muted"><Loader2 size={14} className="animate-spin" /></span>}
            </div>
          )}
          {attachmentErrors[draftKey] && (
            <p className="mb-1 rounded-lg bg-red-bg px-2 py-1 text-xs text-red" role="alert">{attachmentErrors[draftKey]}</p>
          )}
          {((!bot && experts.length > 0) || Boolean(turnBot) || turnSkills.length > 0) && (
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
              {!bot && experts.length > 0 && (
              <div className="inline-flex items-center gap-0.5">
                <Picker
                  variant="chip"
                  icon={<Bot size={13} className={boundExpertId ? "text-amber" : undefined} />}
                  label={boundExpert?.name ?? (boundExpertId || "默认助手")}
                  title={boundExpertId ? `会话已绑定专家：${boundExpert?.name ?? boundExpertId}` : "默认对话模式（点击绑定专家；输入 @ 召唤 Bot，输入 / 召唤 Skill）"}
                  menuClassName="w-[340px] max-w-[calc(100vw-32px)]"
                >
                  {(close) => (
                    <>
                      <div className="sticky top-0 z-10 bg-surface px-1 pb-1.5">
                        <input
                          autoFocus
                          value={expertQuery}
                          onChange={(e) => setExpertQuery(e.target.value)}
                          placeholder="搜索专家、领域或技能"
                          className="oc-field h-8 w-full rounded-lg px-2.5 text-xs text-fg"
                        />
                      </div>
                      <MenuItem
                        primary="默认助手（不调用专家）"
                        sub="普通对话模式，不注入任何专家提示词；输入 @ 召唤 Bot，/ 召唤 Skill"
                        selected={!boundExpertId}
                        icon={<Sparkles size={13} className="text-fg-muted" />}
                        onClick={() => {
                          setBoundExpertId("");
                          setExpertQuery("");
                          close();
                        }}
                      />
                      {expertGroups.map((group) => (
                        <div key={group.domain}>
                          <div className="px-2 pb-0.5 pt-2 text-[10.5px] font-semibold tracking-wide text-fg-faint">{group.label}</div>
                          {group.experts.map((ex) => (
                            <MenuItem
                              key={ex.id}
                              primary={ex.name}
                              sub={ex.skills.slice(0, 3).join(" · ") || ex.description}
                              selected={ex.id === boundExpertId}
                              onClick={() => {
                                setBoundExpertId(ex.id);
                                setExpertQuery("");
                                close();
                              }}
                            />
                          ))}
                        </div>
                      ))}
                      {expertGroups.length === 0 && <div className="px-2 py-4 text-center text-[11.5px] text-fg-faint">没有匹配的专家</div>}
                    </>
                  )}
                </Picker>
                {boundExpertId && (
                  <button
                    type="button"
                    className="flex h-6 w-6 items-center justify-center rounded-full text-fg-faint hover:bg-hover hover:text-fg"
                    title="退出专家模式，恢复默认助手"
                    aria-label="退出专家模式"
                    onClick={() => setBoundExpertId("")}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
              )}
              {turnBot && (
                <TurnBotBadge bot={turnBot} onClear={() => setTurnBotId("")} />
              )}
              <TurnSkillBadges
                skills={turnSkills}
                onRemove={(id) => setTurnSkillIds((prev) => prev.filter((item) => item !== id))}
              />
            </div>
          )}
          {summonTrigger && (
            <SummonMenu
              trigger={summonTrigger.trigger}
              query={summonTrigger.query}
              skills={summonSkills}
              bots={summonBots}
              activeIndex={summonIndex}
              onActiveIndexChange={setSummonIndex}
              onSelectSkill={applySummonSkill}
              onSelectBot={applySummonBot}
              onRefreshSkills={onRefreshSkills}
              onClose={() => setSummonTrigger(null)}
            />
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            className="max-h-[160px] w-full resize-none oc-field-inner px-1 py-0.5 text-[13px] leading-[1.6] text-fg placeholder:text-fg-faint disabled:opacity-50"
            value={draft}
            aria-label={t(taskMode ? "botChat.taskPlaceholder" : "botChat.messagePlaceholder")}
            placeholder={chat.streaming ? t("botChat.replying") : t(taskMode ? "botChat.taskPlaceholder" : "botChat.messagePlaceholder")}
            disabled={composerDisabled}
            onChange={(e) => {
              setDraft(e.target.value);
              syncSummonTrigger(e.target.value, e.target.selectionStart);
            }}
            onClick={(e) => syncSummonTrigger(e.currentTarget.value, e.currentTarget.selectionStart)}
            onKeyUp={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                syncSummonTrigger(e.currentTarget.value, e.currentTarget.selectionStart);
              }
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (summonTrigger && summonCount > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSummonIndex((idx) => (idx + 1) % summonCount);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSummonIndex((idx) => (idx - 1 + summonCount) % summonCount);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  if (summonTrigger.trigger === "/") {
                    const picked = summonSkills[summonIndex] ?? summonSkills[0];
                    if (picked) applySummonSkill(picked);
                  } else {
                    const picked = summonBots[summonIndex] ?? summonBots[0];
                    if (picked) applySummonBot(picked);
                  }
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSummonTrigger(null);
                  return;
                }
              } else if (summonTrigger && e.key === "Escape") {
                e.preventDefault();
                setSummonTrigger(null);
                return;
              }
              if (!shouldSendPrompt(e.nativeEvent, sendShortcut, draft)) return;
              e.preventDefault();
              void submit();
            }}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? []);
              if (files.length > 0) {
                e.preventDefault();
                void attachFiles(files);
              }
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            accept={COMPOSER_ATTACHMENT_ACCEPT}
            multiple
            className="hidden"
            onChange={(e) => {
              void attachFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <div className="mt-1.5 flex flex-wrap items-center gap-1">
            <button
              type="button"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-hover disabled:opacity-50"
              title={attachments.length >= MAX_COMPOSER_ATTACHMENTS ? "每条消息最多 4 个附件" : COMPOSER_ATTACHMENT_HINT}
              aria-label={COMPOSER_ATTACHMENT_LABEL}
              disabled={composerDisabled || attaching || attachments.length >= MAX_COMPOSER_ATTACHMENTS}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={14} />
            </button>
            {bot && (
              <div className="flex items-center gap-0.5 rounded-lg bg-active p-0.5">
                {([false, true] as const).map((mode) => (
                  <button
                    key={String(mode)}
                    type="button"
                    className={`rounded-md px-2 py-1 text-[11px] disabled:opacity-50 ${taskMode === mode ? "bg-surface font-medium text-fg shadow-sm" : "text-fg-muted hover:text-fg"}`}
                    aria-pressed={taskMode === mode}
                    title={mode !== taskMode && imageData.length > 0 ? "移除图片后再切换发送模式" : undefined}
                    disabled={working || attaching || (mode !== taskMode && imageData.length > 0)}
                    onClick={() => setTaskMode(mode)}
                  >
                    {t(mode ? "botChat.execute" : "botChat.chat")}
                  </button>
                ))}
              </div>
            )}
            <div className="flex-1" />
            {botChat && bot && taskMode && (
              <select
                aria-label={t("botChat.selectProject")}
                className="oc-field min-w-0 max-w-[160px] rounded-md px-1 py-1 text-xs text-fg-muted disabled:opacity-50"
                value={projectPath}
                disabled={composerDisabled}
                onChange={(event) => setSelectedProject(event.target.value)}
              >
                <option value="">{t("botChat.selectProject")}</option>
                {bot.projectPath && !botChat.projects.some((project) => project.path === bot.projectPath) && (
                  <option value={bot.projectPath}>{bot.projectPath}</option>
                )}
                {botChat.projects.map((project) => <option key={project.path} value={project.path}>{project.name}</option>)}
              </select>
            )}
            {bot && !taskMode && (
              <BotModelSelector
                value={chosenModel}
                models={models}
                taskModels={taskModels}
                autoImportOnSelect
                onChange={(nextId) => void handleBotModelChange(nextId)}
                reasoningEffort={reasoningEffort}
                onReasoningEffortChange={setReasoningEffort}
                variant="compact"
                align="right"
                disabled={composerDisabled}
              />
            )}
            {!bot && <Picker icon={<ModelIcon name={modelLabel} size={13} fallback={modelId ? "lm-studio" : "auto"} />} label={modelLabel} alignRight title="选择逻辑模型">
              {(close) => (
                <>
                  <MenuItem primary="自动路由" icon={<Sparkles size={15} />} selected={!modelId} onClick={() => { setModelId(""); close(); }} />
                  {models.map((m) => {
                    const pending = activated !== null && !activated.has(m.id);
                    return (
                      <MenuItem
                        key={m.id}
                        primary={m.displayName}
                        icon={<ModelIcon name={m.displayName} />}
                        hint={pending ? "待激活：去模型池配 Key" : undefined}
                        disabled={pending}
                        selected={m.id === modelId}
                        onClick={() => { setModelId(m.id); close(); }}
                      />
                    );
                  })}
                </>
              )}
            </Picker>}
            {composerControl({ busy: chat.streaming }) === "stop" ? (
              <button
                type="button"
                className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90"
                title={t("botChat.stop")}
                aria-label={t("botChat.stop")}
                onClick={() => void chat.cancel()}
              >
                <Square size={11} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90 disabled:bg-active disabled:text-fg-faint"
                disabled={!canSend}
                title={t(taskMode ? "botChat.dispatch" : "botChat.send")}
                aria-label={t(taskMode ? "botChat.dispatch" : "botChat.send")}
                onClick={() => void submit()}
              >
                {chat.dispatching ? <Loader2 size={14} className="animate-spin" /> : <ArrowUp size={16} />}
              </button>
            )}
          </div>
        </div>
        )}
      </div>

      {botChat && bot && inspectorOpen && !dockOpen && (
        <BotInspector
          bot={bot}
          automations={botChat.automations ?? []}
          runs={botChat.botRuns ?? []}
          onManage={botChat.onManage}
          onRunAutomation={botChat.onRunAutomation}
          onOpenTask={botChat.onOpenTask}
          onUseSuggestion={(text) => {
            setDraft(text);
            textareaRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}
