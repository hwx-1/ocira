import { ChoiceField } from "./Controls";
import { SettingsConfirmDialog } from "./settings/SettingsConfirmDialog";
import { PromptTextarea } from "./PromptTextarea";
import { chatPrediction } from "../lib/prompt-prediction";
import { ExecutionPermissions, type ConversationPermissions } from "./ExecutionPermissions";
import { useFileReviewScope, type SetFileReviewScope } from "../hooks/useFileReviewScope";
import { DecisionCard, DecisionContext } from "./visual/DecisionCard";
import { chatGitDecisionTasks } from "../lib/decision-queue";
import { AgentActivity, AgentPicker, NamedAgentCard, type AgentProfiles } from "./NamedAgents";
import { activeAgent, agentAvailable, appendAgentQuote, parseAgentAddress } from "../lib/named-agent";
import { chatExecutionTasks, isLiveExecution, useExecutionActivity, type ActivityTask, type ExecutionFocus, type InspectWorkflow } from "./visual/execution-activity";
import { ComputerUseMiniWindow, ComputerUseRecap } from "./visual/ComputerUseMiniWindow";
import { chatProjectMismatch, outgoingChatProject } from "../lib/chat-project";
import { getReplyTimingRef } from "../lib/reply-timing";
import { groupTaskModels, splitLegacyPlatformDisplay, taskModelName } from "../lib/task-models";
import { availableDefault } from "../lib/model-preferences";
import { ModelIcon, ProviderBrandIcon } from "./ModelIcon";
import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle, Archive, ArrowLeft, ArrowUp, Bot, Check, ChevronDown, ChevronRight, Cloud, GitBranch,
  Folder, Paperclip, Loader2, MessageSquare, Network, PanelRight, Pencil, Plus, RefreshCw, RotateCcw,
  Settings2, Sparkles, Square, Trash2, X
} from "lucide-react";
import {
  BOT_CREATED_KICKOFF, extractBotActionProposals, isBotCreatedKickoff,
  type AttachmentInfo, type BotAutomation, type BotInfo, type BotRun, type ExpertConfig, type LocalSkillView, type LogicalModel, type TaskModelOption
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { BotActionCards } from "./BotActionCards";
import { BotAvatar } from "./BotAvatar";
import { BotInspector } from "./BotInspector";
import { botRoleSummary, useBotFile } from "../hooks/useBotFile";
import { BotModelSelector, type ReasoningEffort } from "./BotModelSelector";
import { useChat } from "../hooks/useChat";
import { chatColumnMax, chatScrollColumn } from "../lib/layout-column";
import { useScrollAnchor } from "../lib/scroll-anchor";
import { useCloudHistory } from "../hooks/useCloudHistory";
import { baseName, relativeTime, type ChatMessageView, type ProjectInfo } from "../lib/workspace-types";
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
import { Markdown } from "./thread/Markdown";
import { GeneratedAssetCards } from "./thread/GeneratedAssetCards";
import { parseGeneratedAssets, type GeneratedAssetView } from "../lib/generated-assets";
import { JumpToLatestButton } from "./thread/JumpToLatestButton";
import { useJumpToLatest } from "../hooks/useJumpToLatest";
import { MessageControls } from "./thread/MessageControls";
import { ReplyList } from "./thread/ReplyProgressRow";
import { WaitingQueueBar } from "./thread/WaitingQueueBar";
import { clearDraft, loadDraft, saveDraft } from "../lib/draft-store";

import { COMPOSER_ATTACHMENT_ACCEPT, COMPOSER_ATTACHMENT_HINT, COMPOSER_ATTACHMENT_LABEL, MAX_COMPOSER_ATTACHMENTS,
  extractClipboardUploadFiles, isImageAttachment, prepareComposerFiles, type ComposerAttachment } from "../lib/document-attachments";
import { DocumentCards, DocumentDraftChip } from "./thread/DocumentCards";
import { OpenProjectActivity } from "./ProjectActivity";
import { ThreadMemoryControls } from "./ThreadMemoryControls";

const EMPTY_FILES: ComposerAttachment[] = [];

interface ChatViewProps {
  sessionRequest?: { id: string };
  onSessionHandled?: () => void;
  chat: ReturnType<typeof useChat>;
  agentProfiles?: AgentProfiles;
  teamRequest?: { botId: string; sessionId: string | null } | null;
  onTeamRequestHandled?: () => void;
  onOpenTeam?: (botId: string) => void;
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
  renderExecution?: (message: ChatMessageView, open: boolean, onClose: () => void,
    onInspect?: InspectWorkflow, onMinimize?: () => void, focus?: ExecutionFocus) => React.ReactNode;
  executionTasks?: ReadonlyMap<string, ActivityTask>;
  onFileReviewScope?: SetFileReviewScope;
  permissions?: ConversationPermissions;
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
  onOpenTask: (taskId: string, sessionId?: string) => void;
  onUpdateBotModel?: (botId: string, preferredModelId: string | null, reasoningEffort: ReasoningEffort) => Promise<void> | void;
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
    void chat.send(BOT_CREATED_KICKOFF, [], props.bot.preferredModelId ?? undefined, undefined, { reasoningEffort: props.bot.reasoningEffort });
  }, [props.autoKickoff, props.disabled, props.visible, props.bot.preferredModelId, props.bot.reasoningEffort, props.onKickoffConsumed, chat]);

  return (
    <ChatView
      chat={chat}
      sessionRequest={props.sessionRequest}
      onSessionHandled={props.onSessionHandled}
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
      executionTasks={props.executionTasks}
      onFileReviewScope={props.onFileReviewScope}
      permissions={props.permissions}
      onOpenTeam={props.onOpenTeam}
      botChat={props}
    />
  );
}

const ICON_BTN =
  "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg";

/** 单条消息：用户侧柔和气泡（支持复制、编辑、撤回），助手侧直接平铺 Markdown 排版与复制操作 */
const ChatMessageItem = React.memo(function ChatMessageItem({
  message,
  streaming,
  member,
  projectPath,
  tailId,
  retryText,
  onEdit,
  onRecall
}: {
  message: ChatMessageView;
  streaming: boolean;
  member?: BotInfo;
  /** 当前项目目录：AI 生成素材的落盘清单一律按它解析成可打开 / 可预览的卡片 */
  projectPath?: string;
  tailId?: number;
  retryText?: string;
  onEdit?: (message: ChatMessageView, newText: string, images: string[]) => Promise<boolean>;
  onRecall?: (messageId: number) => Promise<boolean>;
}) {
  const { lang } = useI18n();
  const botId = member?.id;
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
  // 流式正文由 ReplyList 的当前回复单独订阅。
  const shown = assetSplit.body;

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
        <MessageControls text={shown} retryText={retryText} version={JSON.stringify([message.sessionId, message.id, tailId])}
          editTitle="编辑并覆盖后续对话" recallTitle="撤回此条消息及后续回复"
          hint="重新回答成功后替换本轮和后续回复。已执行的操作会保留"
          onEdit={onEdit && (text => onEdit(message, text, message.images ?? []))}
          onRecall={onRecall && (() => onRecall(message.id))}>
          {shown && <div className="max-w-[85%] rounded-[18px] bg-bubble px-4 py-2.5 text-[13.5px] leading-[1.65] break-words whitespace-pre-wrap text-fg">
            {shown}
          </div>}
        </MessageControls>
      </div>
    );
  }

  const reply = (
    <AssistantReply
      body={shown}
      artifacts={typing ? undefined : message.artifacts}
      bodyRef={getReplyTimingRef(message)}
      state={typing ? "streaming" : "final"}
      copyText={shown}
      shareProject={message.id > 0 ? projectPath : undefined}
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
      {!typing && assetSplit.assets.length > 0 ? (
        <GeneratedAssetCards assets={assetSplit.assets} projectPath={projectPath} />
      ) : null}
    </AssistantReply>
  );
  if (!member) return reply;
  return <div className="min-w-0">
    <div className="mb-2 flex items-center gap-2 text-[13px] font-medium">
      <BotAvatar avatar={member.avatar} size="sm" animated={false} />
      <span className="truncate">{member.name}</span>
    </div>
    {reply}
  </div>;
});

function ChatTaskCard({ task, projectPath, onOpen, onInspect, executionOpen, workflowHold, artifacts = [] }: {
  task: NonNullable<ChatMessageView["task"]>;
  artifacts?: AttachmentInfo[];
  /** 当前项目目录：任务结果里落盘的素材按它解析成可打开 / 可预览的卡片 */
  projectPath?: string;
  onOpen?: (taskId: string) => void;
  onInspect?: (nodeId?: string) => void;
  workflowHold?: ActivityTask["workflowHold"];
  executionOpen?: boolean;
}) {
  const { t } = useI18n();
  const hold = task.status === "waiting_approval" || task.status === "waiting_input" ? undefined : workflowHold;
  const active = !hold && (task.status === "queued" || task.status === "running");
  const { body: resultBody, assets: resultAssets } = parseGeneratedAssets(task.result ?? "");
  return (
    <div className="w-full rounded-xl bg-subtle/70 px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <GitBranch size={14} className="shrink-0 text-fg-muted" />
        <span className="font-medium text-fg">{t("botChat.workerTask")}</span>
        {active && <Loader2 size={12} className="animate-spin text-fg-muted" />}
        <span className={task.status === "waiting_approval" || hold ? "text-amber" : "text-fg-muted"} aria-live="polite">
          {hold ? t(hold.kind === "paused" ? "botChat.paused" : "botChat.workflowBlocked") : t(`botChat.status.${task.status}`)}
        </span>
        {onInspect && task.status !== "unknown" && (
          <button type="button" aria-expanded={executionOpen} data-execution-trigger={task.id}
            className="ml-auto inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-fg hover:bg-hover"
            onClick={() => onInspect(hold?.kind === "failure" && !executionOpen ? hold.nodeId : undefined)}>
            <Network size={13} aria-hidden /> {t(hold?.kind === "failure" && !executionOpen ? "botChat.reviewStep" : "botChat.executionView")}
          </button>
        )}
        {onOpen && task.status !== "unknown" && (
          <button type="button" className="rounded-md px-2 py-1 text-fg hover:bg-hover" onClick={() => onOpen(task.id)}>
            {t(task.status === "waiting_approval" ? "botChat.reviewTask" : "botChat.openTask")}
          </button>
        )}
      </div>
      {task.status !== "unknown" && <ComputerUseRecap key={task.id} task={task} />}
      {(task.result || artifacts.length > 0) && (
        <div className="mt-3 pt-2.5">
          <AssistantReply artifacts={artifacts} body={resultBody} copyText={task.result} state={task.status === "completed" ? "final" : "partial"}
            label={t(task.status === "completed" ? "botChat.finalReply" : "botChat.partialReply")}>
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
export function ChatView({ chat, sessionRequest, onSessionHandled, teamRequest, onTeamRequestHandled, onOpenTeam, agentProfiles, models, taskModels, experts = [], bots = [], skills = [], onRefreshSkills, disabled, dockOpen, toolbar, workspacePath, botChat, onInspectExecution, renderExecution, executionTasks, onFileReviewScope, permissions: permissionsFor }: ChatViewProps & { botChat?: BotChatProps }) {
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
  const { modelId: savedModelId, setModelId } = chat;
  const modelId = chat.activeId ? savedModelId : availableDefault("chat", savedModelId, taskModels);
  const [switchingModel, setSwitchingModel] = useState(false);
  const [modelChangeError, setModelChangeError] = useState<string | null>(null);
  const [boundExpertId, setBoundExpertId] = useState("");
  const [turnBotId, setTurnBotId] = useState("");
  const [turnSkillIds, setTurnSkillIds] = useState<string[]>([]);
  const [summonTrigger, setSummonTrigger] = useState<SummonTriggerMatch | null>(null);
  const [recipient, setRecipient] = useState(() => ({ key: draftKey, id: loadDraft(`agent:${draftKey}`) }));
  const agentId = recipient.key === draftKey ? recipient.id : loadDraft(`agent:${draftKey}`);
  const selectAgent = (id: string) => {
    saveDraft(`agent:${draftKey}`, id);
    setRecipient({ key: draftKey, id });
    setSummonTrigger(null);
  };
  useEffect(() => {
    setTurnBotId("");
    setTurnSkillIds([]);
    setSummonTrigger(null);
  }, [draftKey]);
  const [expertQuery, setExpertQuery] = useState("");
  const [summonIndex, setSummonIndex] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [taskMode, setTaskMode] = useState(false);
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [switchBlocked, setSwitchBlocked] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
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
  const reasoningEffort = bot?.reasoningEffort ?? "default";
  const visible = botChat?.visible ?? true;
  const projectPath = selectedProject ?? bot?.projectPath ?? "";
  // AI 生成素材落盘的目标项目：Bot 与任务模式用选中的项目，普通对话回退到当前打开的项目目录
  const newChatProject = bot?.projectPath || (!bot ? workspacePath : "") || "";
  const sendProject = outgoingChatProject(chat.activeId, newChatProject);
  const assetProjectPath = taskMode ? (projectPath || workspacePath || "")
    : chat.activeId ? (chat.activeProjectPath ?? "") : newChatProject;
  const botScopeConflict = chatProjectMismatch(chat.activeProjectPath, bot?.projectPath);
  const working = chat.streaming || chat.dispatching;
  const protectedThrough = chat.messages.reduce((id, row) => row.task || row.agentRun ? row.id : id, 0);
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
  useEffect(() => {
    if (!sessionRequest || !visible || disabled) return;
    if (working || chat.queuedMessages.length) {
      setSwitchBlocked(true);
    } else {
      if (showingCloud) cloud.closeConversation();
      setTaskMode(false);
      if (chat.activeId !== sessionRequest.id) chat.selectSession(sessionRequest.id);
    }
    onSessionHandled?.();
  }, [sessionRequest, visible, disabled, working, chat.selectSession, chat.queuedMessages.length, showingCloud, cloud.closeConversation, onSessionHandled]);
  useEffect(() => {
    if (!working && !chat.queuedMessages.length || !visible) setSwitchBlocked(false);
  }, [working, chat.queuedMessages.length, visible]);
  const memoryControl = !showingCloud && visible && chat.activeId
    ? <ThreadMemoryControls target={{ kind: "chat", id: chat.activeId }} disabled={disabled} /> : null;
  const agentMode = Boolean(!bot && !showingCloud && agentProfiles);
  const botsById = React.useMemo(() => new Map(bots.map(item => [item.id, item])), [bots]);
  const address = agentMode ? parseAgentAddress(draft, bots) : null;
  const targeted = agentMode && Boolean(agentId || address);
  const targetAgent = agentId ? botsById.get(agentId) : address?.bot;
  const agentPrompt = (address?.prompt ?? draft).trim();
  const agentRuns = React.useMemo(() => chat.messages.flatMap(row =>
    row.agentRun && row.sessionId === chat.activeId && row.agentRun.sessionId === chat.activeId &&
      row.id === row.agentRun.messageId ? [row.agentRun] : []), [chat.messages, chat.activeId]);
  const agentUserIds = new Set(agentRuns.map(run => run.userMessageId));
  const activeRuns = agentRuns.filter(activeAgent);
  const hasActiveAgents = agentMode && activeRuns.length > 0;
  const mixedInvocation = agentMode && !targeted && draft.trimStart().startsWith("/") &&
    Boolean(resolveInlineSummons(draft, { skills, bots }).bot);
  const agentConflict = !targeted ? "" :
    !targetAgent ? address?.ambiguous ? (isEn ? "Duplicate name. Select one agent below." : "名称重复，请从下方「智能体」中明确选择。")
      : (isEn ? "Select an available agent or remove the mention." : "请选择可用智能体，或移除 @ 提及。")
    : !agentAvailable(targetAgent, assetProjectPath) ? (isEn ? "Agent paused or outside this project." : "智能体已停用或不属于当前项目。")
    : (agentId && address && address.bot?.id !== agentId) || agentPrompt.startsWith("@")
      ? (isEn ? "One agent per request. Remove the extra mention." : "每条任务只能交给一个智能体，请移除额外的 @ 提及。")
    : attachments.length || turnSkillIds.length || boundExpertId || turnBotId || resolveInlineSummons(agentPrompt, { skills }).skills.length
      ? (isEn ? "Remove attachments, skills or role templates before sending." : "独立任务仅支持文本，请先移除附件、技能或角色模板。")
    : agentPrompt.length > 16000 ? (isEn ? "Maximum 16,000 characters." : "任务文本不能超过 16,000 字。") : "";
  const chooseAgent = (agent: BotInfo) => {
    if (address) setDraft(address.prompt);
    setTurnBotId("");
    selectAgent(agent.id);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };
  // Team selection is a one-shot address change in the same local draft. Never send,
  // discard its text, or silently address a different session if the user changed chats.
  useEffect(() => {
    if (!teamRequest || bot) return;
    onTeamRequestHandled?.();
    if (teamRequest.sessionId !== chat.activeId || !agentProfiles || disabled) return;
    const member = bots.find(item => item.id === teamRequest.botId);
    if (!member || !agentAvailable(member, chat.activeId ? chat.activeProjectPath ?? "" : newChatProject)) return;
    if (showingCloud) cloud.closeConversation();
    setTaskMode(false);
    setTurnBotId("");
    setSessionsOpen(false);
    selectAgent(member.id);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [teamRequest]);
  const reviewSession = !showingCloud && (visible || onFileReviewScope) ? chat.activeId : null;
  const executionScope = visible && renderExecution ? reviewSession : null;
  const decisionState = React.useContext(DecisionContext);
  const gitDecisionTasks = React.useMemo(
    () =>
      !showingCloud && !bot && decisionState
        ? chatGitDecisionTasks(decisionState.approvals, chat.messages, "Git 协同审批", chat.activeId)
        : [],
    [showingCloud, bot, decisionState, chat.messages, chat.activeId]
  );
  // Keep the approved plan's explicit run button mounted after the pending card disappears.
  const decisionScope = executionScope ?? (!bot && visible ? reviewSession : null);
  const localTasks = React.useMemo(
    () => chatExecutionTasks(reviewSession, chat.messages, executionTasks),
    [reviewSession, chat.messages, executionTasks]
  );
  const taskIds = React.useMemo(() => localTasks.map(task => task.id), [localTasks]);
  useFileReviewScope(onFileReviewScope, !chat.loadingHistory && !botScopeConflict ? reviewSession : null, taskIds);
  const permissions = permissionsFor?.(executionScope ? { kind: "chat", id: executionScope } : null, taskIds);
  const execution = useExecutionActivity(executionScope, localTasks);
  const executionId = execution.mode !== "closed" ? execution.current?.id : undefined;
  const executionMessage = executionId ? chat.messages.find(item =>
    item.sessionId === executionScope && item.task?.id === executionId && item.task.status !== "unknown"
  ) : undefined;
  useEffect(() => {
    if (!disabled && executionId) onInspectExecution?.(executionId);
  }, [disabled, executionId, onInspectExecution]);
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
   * 用户在底部时新内容（含流式增量）自动跟随；上滑离开底部后不再拽回，
   * 改为累计未读条数并浮出按钮，点击后平滑回到最新消息。
   * 只读云端会话不启用（沿用上面按会话首次加载贴底的逻辑）。
   */
  const jump = useJumpToLatest({
    ref: scrollRef,
    enabled: !showingCloud,
    count: showingCloud ? cloudMessages.length : chat.messages.length,
    streaming: !showingCloud && chat.streaming,
    followKey: `${showingCloud ? 1 : 0}:${chat.streaming ? 1 : 0}:${chat.progress?.compacting ? 1 : 0}:${chat.progress?.reasoningAt ? 1 : 0}`,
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
    if (targeted) {
      setAttachmentErrors(prev => ({ ...prev, [draftKey]: isEn ? "Agent tasks accept text only. File not uploaded." : "智能体仅接收文本，文件未上传。" }));
      return;
    }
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
  const summonBots = summonTrigger?.trigger === "@" ? rankSummonBots(
    agentMode ? bots.filter(item => agentAvailable(item, assetProjectPath)) : bots, summonTrigger.query) : [];
  const summonCount = summonTrigger?.trigger === "/" ? summonSkills.length : summonBots.length;
  const boundExpert = !bot && boundExpertId ? experts.find((x) => x.id === boundExpertId) : undefined;
  const turnBot = turnBotId ? botsById.get(turnBotId) : undefined;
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
    if (agentMode) {
      setTurnBotId("");
      selectAgent(pickedBot.id);
    } else setTurnBotId(pickedBot.id);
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
  const canSend = !composerDisabled && !attaching && hasContent && !mixedInvocation &&
    (targeted ? !chat.streaming && !agentConflict && !!agentPrompt :
      (taskMode ? Boolean(projectPath) : !botScopeConflict));

  const chosenModel = bot ? (bot.preferredModelId ?? "") : modelId;
  const effectiveExpertId = !bot ? (boundExpertId || undefined) : undefined;
  const { editMessage } = chat;
  const editHistoryMessage = React.useCallback(
    async (message: ChatMessageView, newText: string, images: string[]) => {
      return editMessage(message.id, newText, images, chosenModel, effectiveExpertId, {
        attachments: message.attachments, reasoningEffort: bot?.reasoningEffort
      }, bot?.projectPath);
    },
    [editMessage, chosenModel, effectiveExpertId, bot?.reasoningEffort, bot?.projectPath]
  );

  useEffect(() => {
    setModelChangeError(null);
  }, [chat.activeId]);

  const submit = async () => {
    if (!canSend) return;
    setModelChangeError(null);
    if (targeted) {
      if (!targetAgent || agentConflict) return;
      const accepted = await chat.startAgent({ botId: targetAgent.id, prompt: agentPrompt, projectPath: sendProject });
      if (accepted) {
        clearDraft(draftKey);
        selectAgent("");
        setDraftState(current => current === draft ? "" : current);
        setAttachmentErrors(prev => ({ ...prev, [draftKey]: "" }));
        jump.jumpToLatest("auto");
      }
      return;
    }
    const inline = resolveInlineSummons(draft, { bots: agentMode ? [] : bots, skills });
    const effectiveBotId = turnBotId || inline.bot?.id || undefined;
    const effectiveSkillIds = [...new Set([...turnSkillIds, ...inline.skills.map((skill) => skill.id)])];
    const textToSend = (inline.bot || inline.skills.length > 0 ? inline.cleanedText : draft).trim()
      || (attachments.length ? "请阅读并分析附件，概括主要内容与关键发现。" : "");
    const documents: AttachmentInfo[] = attachments.filter((file) => !isImageAttachment(file)).map((file) => ({
      id: file.id, name: file.name, mimeType: file.mimeType ?? "application/octet-stream",
      size: file.size ?? 0, createdAt: file.createdAt ?? Date.now(), kind: "document"
    }));
    let dispatchAttachmentIds: string[] | undefined;
    if (taskMode && attachments.length > 0) {
      try {
        dispatchAttachmentIds = [];
        for (const file of attachments) {
          if (isImageAttachment(file) && file.dataURL && !file.id.startsWith("att_")) {
            const info = await daemonRpc.request<AttachmentInfo>("attachment.upload", {
              name: file.name,
              mimeType: file.mimeType || "image/png",
              data: file.dataURL
            });
            dispatchAttachmentIds.push(info.id);
          } else {
            dispatchAttachmentIds.push(file.id);
          }
        }
      } catch (err) {
        setAttachmentErrors((prev) => ({ ...prev, [draftKey]: err instanceof Error ? err.message : String(err) }));
        return;
      }
    }
    const accepted = taskMode
      ? await chat.dispatch(textToSend, projectPath, effectiveSkillIds, dispatchAttachmentIds)
      : await chat.send(
          textToSend,
          imageData,
          chosenModel,
          effectiveExpertId,
          { attachments: documents, reasoningEffort: bot?.reasoningEffort, summonedBotId: effectiveBotId, skillIds: effectiveSkillIds, projectPath: sendProject }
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

  const matchedTaskModel = taskModels?.find((m) => m.logicalModelId === chosenModel || m.id === chosenModel);
  const modelLabel = chosenModel
    ? (matchedTaskModel
        ? taskModelName(matchedTaskModel)
        : splitLegacyPlatformDisplay(models.find((m) => m.id === chosenModel)?.displayName ?? chosenModel).model)
    : (bot ? (isEn ? "Chat default" : "聊天默认") : t("botChat.autoModel"));

  const handleBotModelChange = async (nextId: string, effort: ReasoningEffort = nextId === chosenModel ? reasoningEffort : "default") => {
    if (!bot || !botChat?.onUpdateBotModel || switchingModel) return;
    setModelChangeError(null);
    if ((nextId || "") === chosenModel && effort === reasoningEffort) return;
    setSwitchingModel(true);
    try {
      await botChat.onUpdateBotModel(bot.id, nextId || null, effort);
    } catch (err) {
      setModelChangeError(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchingModel(false);
    }
  };

  const lastMessage = chat.messages.at(-1);
  const retryableUserMessage = lastMessage?.role === "user" && !agentUserIds.has(lastMessage.id) && !hasActiveAgents ? lastMessage : null;

  const retryLastUserMessage = () => {
    if (!retryableUserMessage || composerDisabled || botScopeConflict) return;
    setModelChangeError(null);
    void chat.send(
      retryableUserMessage.content,
      retryableUserMessage.images ?? [],
      chosenModel || undefined,
      undefined,
      { retry: true, reasoningEffort: bot?.reasoningEffort, attachments: retryableUserMessage.attachments, projectPath: sendProject }
    );
  };

  const activeSessionTitle = chat.sessions.find((s) => s.id === chat.activeId)?.title || (isEn ? "Main chat" : "主聊天");
  const isOnlyKickoffFailed = Boolean(bot) && !working && chat.messages.length > 0 &&
    chat.messages.every((m) => m.role === "user" && isBotCreatedKickoff(m.content));
  const showWelcome = !showingCloud && (chat.messages.length === 0 || isOnlyKickoffFailed) && !chat.loadingHistory;
  const welcomeMember = bot ?? (agentMode ? targetAgent : undefined);
  const welcomeRole = useBotFile(showWelcome ? bot?.id : undefined, "SOUL.md");
  const kickoffError = isOnlyKickoffFailed
    ? chat.error || (isEn ? "No reply yet. Retry the first message." : "首次对话尚未收到回复，可以重试。")
    : null;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 bg-surface">
      <SettingsConfirmDialog open={!!deleteTarget} tone="danger" busy={deleting}
        title={isEn ? "Delete conversation?" : "删除会话？"}
        description={isEn ? `“${deleteTarget?.title}” and its messages will be deleted. This cannot be undone.`
          : `将删除「${deleteTarget?.title}」及其消息。此操作无法撤销。`}
        confirmLabel={isEn ? "Delete" : "确认删除"}
        confirmDisabled={working || disabled || !chat.sessions.some(s => s.id === deleteTarget?.id) ||
          (hasActiveAgents && deleteTarget?.id === chat.activeId)}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget || deleting) return;
          setDeleting(true);
          try { await chat.deleteSession(deleteTarget.id); setDeleteTarget(null); }
          finally { setDeleting(false); }
        }} />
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
                      disabled={working || (hasActiveAgents && s.id === chat.activeId)}
                      onClick={() => void chat.archiveSession(s.id)}
                    >
                      <Archive size={11} />
                    </button>
                    <button type="button" className={ICON_BTN} title="删除会话" disabled={working || (hasActiveAgents && s.id === chat.activeId)} onClick={() => setDeleteTarget({ id: s.id, title: s.title })}>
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
          <header className="flex h-[58px] shrink-0 items-center gap-2 border-b border-line px-3.5">
            {onOpenTeam && <button type="button" className="oc-button oc-button--icon" title={t("nav.experts")}
              aria-label={t("nav.experts")} onClick={() => onOpenTeam(bot.id)}><ArrowLeft size={16} /></button>}
            <BotAvatar avatar={bot.avatar} size="md" />
            <strong className="max-w-[25%] truncate text-sm">{bot.name}</strong>
            {bot.enabled && <span className="hidden shrink-0 items-center gap-1.5 text-xs text-green min-[1024px]:inline-flex">
              <span className="size-1.5 rounded-full bg-green" />{t("expertLibrary.enabled")}
            </span>}
            <div className="relative flex min-w-0 items-center gap-1">
              <button
                type="button"
                onClick={() => setSessionsOpen((v) => !v)}
                className="inline-flex h-7 max-w-[200px] items-center gap-1.5 rounded-lg bg-subtle px-2.5 text-[12px] font-medium text-fg transition-colors hover:bg-hover"
              >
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
                              onClick={() => setDeleteTarget({ id: s.id, title: s.title })}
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
            {assetProjectPath && <span className="hidden min-w-0 max-w-[22%] items-center gap-1.5 text-xs text-fg-muted min-[940px]:inline-flex">
              <Folder size={14} className="shrink-0" />
              <span className="truncate">{botChat.projects.find(item => item.path === assetProjectPath)?.name || baseName(assetProjectPath)}</span>
            </span>}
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
            {memoryControl}
            {toolbar}
          </header>
        )}
        {!bot && (toolbar || memoryControl) && (
          <header className="flex h-[48px] shrink-0 items-center justify-end gap-2 px-3.5">{memoryControl}{toolbar}</header>
        )}
        <div className="relative flex min-h-0 flex-1 flex-col">
        <div className={`${chatScrollColumn(dockOpen)} oc-chat-messages flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 pt-6 pb-3`} ref={scrollRef}>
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
          {showWelcome && (
            <div className={`m-auto flex w-full flex-col items-center gap-3 py-6 text-center ${targeted ? "max-w-[620px]" : "max-w-[440px]"}`}>
              {welcomeMember ? (
                <BotAvatar avatar={welcomeMember.avatar} size="2xl" state={working ? "working" : "idle"} />
              ) : (
                <MessageSquare size={26} className="text-fg-faint" />
              )}
              <div>
                <h2 className="m-0 text-[21px] font-semibold tracking-tight text-fg">
                  {bot ? bot.name : welcomeMember
                    ? (isEn ? `Assign to ${welcomeMember.name}` : `交给${welcomeMember.name}处理`)
                    : isEn ? "Start a chat" : "开始对话"}
                </h2>
                <p className="mt-1 text-[12.5px] leading-relaxed text-fg-muted">
                  {bot
                    ? (botRoleSummary(welcomeRole.view?.content ?? "") || (isEn ? `Powered by ${modelLabel}` : `由 ${modelLabel} 驱动`))
                    : agentMode && targetAgent ? t("team.limits")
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
                      disabled={composerDisabled || botScopeConflict}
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
          {!showingCloud && !isOnlyKickoffFailed && (
            <ReplyList messages={chat.messages} progress={chat.progress}>{(message, index) => {
              const isLatestAssistant =
                index === chat.messages.length - 1 && message.role === "assistant";
              const namedPrompt = agentUserIds.has(message.id);
              const protectedTurn = namedPrompt || hasActiveAgents || working || chat.loadingHistory ||
                message.id < 1 || !!chat.queuedMessages.length || message.id <= protectedThrough;
              return message.agentRun && message.sessionId === chat.activeId && message.agentRun.sessionId === chat.activeId
                && message.id === message.agentRun.messageId ? (
                <NamedAgentCard key={message.agentRun.id} run={message.agentRun} disabled={disabled || !agentMode}
                  avatar={botsById.get(message.agentRun.botId)?.avatar}
                  busy={working || chat.loadingHistory} stale={chat.agentSyncError} onCancel={chat.cancelAgent}
                  onQuote={!agentMode || composerDisabled || targeted || turnBotId || turnSkillIds.length || boundExpertId
                    ? undefined : run => {
                      if (run.sessionId !== chat.activeId) return;
                      setDraft(current => appendAgentQuote(current, run, isEn));
                      setSummonTrigger(null);
                      requestAnimationFrame(() => {
                        const field = textareaRef.current;
                        field?.focus();
                        if (field) field.setSelectionRange(field.value.length, field.value.length);
                      });
                    }}
                  onRetry={async retry => {
                    const accepted = await chat.startAgent({ retry });
                    if (accepted) jump.jumpToLatest("auto");
                    return accepted;
                  }} />
              ) : message.task ? (
                <ChatTaskCard
                  key={message.id}
                  task={message.task}
                  artifacts={message.artifacts}
                  projectPath={assetProjectPath || undefined}
                  onOpen={botChat ? id => botChat.onOpenTask(id, message.sessionId) : undefined}
                  workflowHold={executionScope === message.sessionId ? executionTasks?.get(message.task.id)?.workflowHold : undefined}
                  onInspect={renderExecution ? nodeId => nodeId ? execution.inspect(message.task!.id, nodeId) : execution.toggle(message.task!.id) : undefined}
                  executionOpen={execution.mode === "board" && executionId === message.task.id}
                />
              ) : (
                <ChatMessageItem
                  key={`${message.id}_${index}`}
                  message={message}
                  streaming={isLatestAssistant && chat.streaming}
                  member={botChat?.bot}
                  projectPath={chat.activeProjectPath || undefined}
                  tailId={chat.messages.at(-1)?.id}
                  retryText={message.id === chat.failedEdit?.target.messageId ? chat.failedEdit.text : undefined}
                  onEdit={message.role === "user" && !protectedTurn && !working && !botScopeConflict ? editHistoryMessage : undefined}
                  onRecall={message.role === "user" && !protectedTurn ? chat.recallMessage : undefined}
                />
              );
            }}</ReplyList>
          )}
          {switchBlocked && <div role="status" className="flex items-center gap-2 text-[13px] text-amber">
            <span>{isEn ? "Wait for pending messages before switching conversations." : "当前会话仍在回复或有消息待发送，请稍后再切换。"}</span>
            <button type="button" className="oc-button oc-button--icon" onClick={() => setSwitchBlocked(false)}
              aria-label={isEn ? "Dismiss" : "关闭"}><X size={14} /></button>
          </div>}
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
                      disabled={composerDisabled || botScopeConflict}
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
          {executionMessage && executionId && renderExecution?.(executionMessage, true, execution.close,
            execution.mode === "activity" ? (id, target) => execution.inspect(executionId, id, target) : undefined, execution.minimize, execution.focus)}
          {!showingCloud && !chat.loadingHistory && chat.activeId && botChat?.visible !== false && (
            <ComputerUseMiniWindow key={chat.activeId}
              tasks={chat.messages.flatMap(m => m.sessionId === chat.activeId && m.task && m.task.status !== "unknown" ? [m.task] : [])} />
          )}
          <JumpToLatestButton
            visible={jump.visible}
            unread={jump.unread}
            onClick={() => jump.jumpToLatest()}
          />
        </div>

        {!showingCloud && !taskMode && chat.activeId && chat.activeProjectPath !== undefined &&
          (chat.activeProjectPath || newChatProject) && (
            <div className={`mx-auto flex w-[calc(100%-40px)] items-center gap-1.5 py-1 text-[11px] ${botScopeConflict ? "text-amber" : "text-fg-muted"} ${chatColumnMax(dockOpen)}`}>
              <Folder size={12} className="shrink-0" aria-hidden />
              <span className="min-w-0 flex-1 break-words" title={chat.activeProjectPath ?? undefined}>
                {botScopeConflict ? t("projectArchive.botMoved") : chat.activeProjectPath
                  ? t("projectArchive.chatProject", { project: baseName(chat.activeProjectPath) })
                  : t("projectArchive.chatUnbound")}
              </span>
              {chat.activeProjectPath && <OpenProjectActivity path={chat.activeProjectPath} />}
            </div>
          )}
        {modelChangeError && (
          <div role="alert" className={`mx-auto flex w-[calc(100%-40px)] items-center gap-2 text-xs text-red ${chatColumnMax(dockOpen)}`}>
            <span className="min-w-0 flex-1 break-words">
              {isEn ? `Could not switch models. Still using ${modelLabel}. ` : `切换失败，仍使用 ${modelLabel}。`}{modelChangeError}
            </span>
            <button type="button" aria-label={isEn ? "Dismiss" : "关闭"} onClick={() => setModelChangeError(null)}><X size={14} /></button>
          </div>
        )}
        {agentMode && activeRuns.length > 0 && <div className={`mx-auto mt-1 w-[calc(100%-40px)] ${chatColumnMax(dockOpen)}`}>
          <AgentActivity key={chat.activeId} botsById={botsById} runs={activeRuns} stale={disabled || chat.agentSyncError} />
        </div>}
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
        {decisionScope && !chat.loadingHistory && !botScopeConflict && (
          <div className={`mx-auto w-[calc(100%-40px)] ${chatColumnMax(dockOpen)}`}>
            <DecisionCard
              key={decisionScope}
              tasks={[
                ...localTasks.map(task => ({ ...task, label: bot?.name || activeSessionTitle })),
                ...gitDecisionTasks.map(task => ({ ...task, label: activeSessionTitle || task.label }))
              ]}
              onFollowUpCommand={(cmd) => {
                const targetProject = chat.activeProjectPath ?? (newChatProject || undefined);
                return chat.send(cmd, [], chosenModel, undefined, { projectPath: targetProject });
              }}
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
          className={`oc-message-box relative mx-auto mt-2 mb-4 w-[calc(100%-40px)] oc-field ${chatColumnMax(dockOpen)}`}
          data-dragging={dragOver || undefined}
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
          {mixedInvocation && <p role="alert" className="mb-1 text-xs text-amber">
            {isEn ? "Skills cannot run with an independent agent. Remove the skill or the mention."
              : "独立智能体不支持同时调用技能。请移除技能或 @ 提及。"}
          </p>}
          {targeted && chat.streaming && <p className="mb-1 text-[11.5px] text-fg-muted">
            {isEn ? "Wait until the current chat reply finishes before starting a new run." : "当前对话回复结束后，可发送新的智能体任务。"}
          </p>}
          {targeted && <div data-agent-target className="mb-2 space-y-1 text-[11.5px] text-fg-muted">
            <div className="flex flex-wrap items-center gap-1.5">
              {targetAgent && onOpenTeam && <button type="button" className="oc-button oc-button--icon oc-button--compact"
                aria-label={t("nav.experts")} title={t("nav.experts")} onClick={() => onOpenTeam(targetAgent.id)}><ArrowLeft size={14} /></button>}
              <span className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-blue/10 px-2.5 py-1 text-blue">
                {targetAgent && <BotAvatar avatar={targetAgent.avatar} size="xs" />}
                <strong className="max-w-[180px] truncate font-medium">@{targetAgent?.name || address?.token || agentId}</strong>
                <span>{isEn ? "Independent task" : "独立任务"}</span>
                <button type="button" aria-label={isEn ? "Clear agent" : "移除智能体"} disabled={chat.dispatching}
                  onClick={() => { if (address) setDraft(address.prompt); selectAgent(""); setAttachmentErrors(prev => ({ ...prev, [draftKey]: "" })); }}
                  className="rounded-full p-0.5 hover:bg-hover"><X size={12} /></button>
              </span>
              {targetAgent && agentAvailable(targetAgent, assetProjectPath) && <button type="button"
                className="rounded-full px-2 py-1 hover:bg-hover hover:text-fg" disabled={chat.dispatching}
                title={isEn ? "Use as a persona in regular chat instead" : "改为在普通对话中借用角色，不启动独立任务"}
                onClick={() => { if (address) setDraft(address.prompt); selectAgent(""); setTurnBotId(targetAgent.id); }}>
                {isEn ? "Use persona instead" : "切换为仅借用人设"}
              </button>}
            </div>
            {(!showWelcome || !targetAgent) && <p>{isEn ? "Only this text and the saved role. No project files, history or tools." : "仅使用本次输入和已保存的职责，不读取项目文件、对话历史或调用工具。"}</p>}
            {agentConflict && <p role="alert" className="text-amber">{agentConflict}</p>}
          </div>}
          {((!bot && (!targeted || !!boundExpertId) && experts.length > 0) || Boolean(turnBot) || turnSkills.length > 0) && (
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
              {!bot && (!targeted || !!boundExpertId) && experts.length > 0 && (
              <div className="inline-flex items-center gap-0.5">
                <Picker
                  variant="chip"
                  icon={<Bot size={13} className={boundExpertId ? "text-amber" : undefined} />}
                  label={boundExpert?.name ?? (boundExpertId || t("team.assistant"))}
                  title={boundExpertId ? t("team.bound", { name: boundExpert?.name ?? boundExpertId }) : t("team.bind")}
                  menuClassName="w-[340px] max-w-[calc(100vw-32px)]"
                >
                  {(close) => (
                    <>
                      <div className="sticky top-0 z-10 bg-surface px-1 pb-1.5">
                        <input
                          autoFocus
                          value={expertQuery}
                          onChange={(e) => setExpertQuery(e.target.value)}
                          placeholder={t("expertLibrary.searchPlaceholder")}
                          className="oc-field h-8 w-full rounded-lg px-2.5 text-xs text-fg"
                        />
                      </div>
                      <MenuItem
                        primary={t("team.assistant")}
                        sub={t("team.noTemplate")}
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
                          <div className="px-2 pb-0.5 pt-2 text-[10.5px] font-semibold tracking-wide text-fg-faint">{t(`expertLibrary.domain.${group.domain}`)}</div>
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
                      {expertGroups.length === 0 && <div className="px-2 py-4 text-center text-[11.5px] text-fg-faint">{t("expertLibrary.noMatches")}</div>}
                    </>
                  )}
                </Picker>
                {boundExpertId && (
                  <button
                    type="button"
                    className="flex h-6 w-6 items-center justify-center rounded-full text-fg-faint hover:bg-hover hover:text-fg"
                    title={t("team.unbind")}
                    aria-label={t("team.unbind")}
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
              independentAgent={agentMode}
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
          <PromptTextarea
            fieldRef={textareaRef}
            prediction={prefs.showSuggestedPrompts && visible && !working && !hasActiveAgents &&
              !targeted && !summonTrigger && !turnBotId && !turnSkillIds.length && !attaching && !attachments.length &&
              !chat.loadingHistory && !chat.queuedMessages.length && !chat.error && !botScopeConflict &&
              !localTasks.some(isLiveExecution) && !taskMode
                ? chatPrediction(chat.activeId, lastMessage, bot ? "bot" : "chat") : null}
            onAccept={setDraft}
            rows={1}
            className="max-h-[160px] w-full resize-none oc-field-inner px-1 py-0.5 text-[13px] leading-[1.6] text-fg placeholder:text-fg-faint disabled:opacity-50"
            value={draft}
            aria-label={t(taskMode ? "botChat.taskPlaceholder" : "botChat.messagePlaceholder")}
            placeholder={targeted ? (isEn ? "Describe a text task or paste a snippet…" : "描述任务或粘贴需要处理的文本…")
              : chat.streaming ? t("botChat.replying")
              : bot && !taskMode ? (isEn ? `Message ${bot.name}…` : `给${bot.name}发送消息…`)
              : t(taskMode ? "botChat.taskPlaceholder" : "botChat.messagePlaceholder")}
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
              const files = extractClipboardUploadFiles(e.clipboardData);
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
              disabled={targeted || composerDisabled || attaching || attachments.length >= MAX_COMPOSER_ATTACHMENTS}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={14} />
            </button>
            {agentMode && agentProfiles && <AgentPicker key={draftKey} profiles={agentProfiles}
              bots={bots} models={models} taskModels={taskModels} selectedId={targetAgent?.id}
              projectPath={assetProjectPath} disabled={composerDisabled || attaching} onSelect={chooseAgent} />}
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
            {permissions && (
              <ExecutionPermissions
                {...permissions}
                conversation={executionScope ? { kind: "chat", id: executionScope } : undefined}
                disabled={permissions.disabled || disabled || chat.loadingHistory}
                roots={projectPath ? [projectPath] : workspacePath ? [workspacePath] : []}
                followUp={false}
              />
            )}
            <div className="flex-1" />
            {botChat && bot && taskMode && (
              <ChoiceField aria-label={t("botChat.selectProject")}
                className="oc-field min-w-0 max-w-[160px] rounded-md px-1 py-1 text-xs text-fg-muted disabled:opacity-50"
                value={projectPath} disabled={composerDisabled}
                options={[
                  ["", t("botChat.selectProject")],
                  ...(bot.projectPath && !botChat.projects.some((project) => project.path === bot.projectPath) ? [[bot.projectPath, bot.projectPath] as const] : []),
                  ...botChat.projects.map(project => [project.path, project.name] as const)
                ]}
                onChange={setSelectedProject} />
            )}
            {bot && !taskMode && (
              <BotModelSelector
                value={chosenModel}
                models={models}
                taskModels={taskModels}
                autoImportOnSelect
                onChange={(nextId) => void handleBotModelChange(nextId)}
                reasoningEffort={reasoningEffort}
                onReasoningEffortChange={(effort) => void handleBotModelChange(chosenModel, effort)}
                variant="compact"
                align="right"
                disabled={composerDisabled}
              />
            )}
            {targeted && targetAgent && <span className="max-w-[175px] truncate px-2 text-xs text-fg-muted">
              {targetAgent.preferredModelId || (isEn ? "Automatic" : "自动模型")}
              {targetAgent.reasoningEffort && targetAgent.reasoningEffort !== "default" ? ` · ${targetAgent.reasoningEffort}` : ""}
            </span>}
            {!bot && !targeted && <Picker variant="model" icon={<ModelIcon name={modelLabel} size={13} fallback={modelId ? "lm-studio" : "auto"} />} label={modelLabel} alignRight title="选择逻辑模型">
              {(close) => (
                <>
                  <MenuItem primary="自动路由" icon={<Sparkles size={15} />} selected={!modelId} onClick={() => { setModelId(""); close(); }} />
                  {taskModels ? groupTaskModels(taskModels).map(({ key, label: group, iconId, entries }) => (
                    <div key={key} role="group" aria-label={group} className="mt-2 pt-1">
                      <div className="flex items-center gap-1.5 px-2.5 pb-1 text-[10.5px] font-medium text-fg-faint">
                        {iconId && <ProviderBrandIcon id={iconId} size={11} />}
                        <span className="truncate">{group}</span>
                      </div>
                      {entries.map((entry) => {
                        const targetId = entry.logicalModelId ?? entry.id;
                        const pending = entry.id.startsWith("pending:") || (activated !== null && !activated.has(targetId));
                        const name = taskModelName(entry);
                        return (
                          <MenuItem
                            key={entry.id}
                            primary={name}
                            icon={<ModelIcon name={entry.upstreamModelIds?.[0] || entry.actualModelName || name} baseUrl={entry.personal?.baseUrl} providerType={entry.personal?.providerType} />}
                            hint={pending ? "待激活：去模型池配 Key" : undefined}
                            disabled={pending || !entry.available}
                            selected={targetId === modelId}
                            onClick={() => { setModelId(targetId); close(); }}
                          />
                        );
                      })}
                    </div>
                  )) : models.map((m) => {
                    const pending = activated !== null && !activated.has(m.id);
                    const cleanName = splitLegacyPlatformDisplay(m.displayName).model;
                    return (
                      <MenuItem
                        key={m.id}
                        primary={cleanName}
                        icon={<ModelIcon name={cleanName} />}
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
                title={targeted ? (isEn ? "Run agent" : "交给智能体") : t(taskMode ? "botChat.dispatch" : "botChat.send")}
                aria-label={targeted ? (isEn ? "Run agent" : "交给智能体") : t(taskMode ? "botChat.dispatch" : "botChat.send")}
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
          onOpenChatSession={(sessionId) => {
            chat.selectSession(sessionId);
          }}
        />
      )}
    </div>
  );
}
