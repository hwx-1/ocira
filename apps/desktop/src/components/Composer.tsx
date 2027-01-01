import { ChoiceCheck } from "./Controls";
import { PromptTextarea } from "./PromptTextarea";
import type { PromptPrediction } from "../lib/prompt-prediction";
import { TaskModelPicker } from "./TaskModelPicker";
import React, { useEffect, useRef, useState } from "react";
import { Bot, FileOutput, Folder, FolderPlus, GitBranch, Plus, Loader2, Monitor, Sparkles, X } from "lucide-react";
import { parseGitConversationCommand } from "@myagent/protocol-sdk";
import type { ApprovalPolicy, ArtifactDeliveryMode, BotInfo, ExpertConfig, LocalSkillView, LogicalModel, SandboxMode, TaskModelOption, UsageStats } from "@myagent/protocol-sdk";
import { modelUnavailableReason, taskModelName } from "../lib/task-models";
import { usePrefs } from "../hooks/usePrefs";
import { daemonRpc } from "../lib/daemon-rpc";
import { t } from "../lib/i18n";
import { disposeVoice, getVoiceStatus, startRecording, stopRecording, subscribeVoiceStatus, type VoiceStatus } from "../lib/voice";
import { uniqueFolders } from "../lib/project-folders";
import { baseName } from "../lib/workspace-types";
import { filterExperts, groupExpertsByDomain } from "../lib/expert-groups";
import {
  detectSummonTrigger,
  rankSummonBots,
  rankSummonSkills,
  stripSummonTrigger,
  type SummonTriggerMatch
} from "../lib/summon-invocation";
import { shouldSendPrompt } from "../lib/shortcuts";
import { composerAction } from "../lib/composer-control";
import { ComposerActionButton } from "./ComposerActionButton";
import { chatColumnMax } from "../lib/layout-column";
import { ProjectPickerDialog } from "./ProjectPickerDialog";
import { SummonMenu, TurnBotBadge, TurnSkillBadges } from "./SummonMenu";
import { MenuItem, Picker } from "./Picker";
import { ExecutionPermissions } from "./ExecutionPermissions";
import { ContextUsageEntry } from "./ContextUsageEntry";

import { COMPOSER_ATTACHMENT_ACCEPT, COMPOSER_ATTACHMENT_HINT, COMPOSER_ATTACHMENT_LABEL, MAX_COMPOSER_ATTACHMENTS, extractClipboardUploadFiles, isImageAttachment, type ComposerAttachment } from "../lib/document-attachments";
import { DocumentDraftChip } from "./thread/DocumentCards";

export type PendingAttachment = ComposerAttachment;

export interface ComposerProps {
  prediction: PromptPrediction | null;
  value: string;
  onChange: (v: string) => void;
  onSubmit: (allowLocalExtraRoots: boolean) => void;
  submitting: boolean;
  disabled?: boolean;
  placeholder: string;
  workspace: string;
  onWorkspaceChange: (primary: string, extra: string[]) => void;
  /** 将选中的文件夹注册到侧栏项目列表（名称可自定义，不改动磁盘目录名） */
  onRegisterProject?: (path: string, name?: string) => Promise<unknown>;
  /** 附加根：与主目录共同访问的其它本机文件夹（各自独立 Git 仓库，直接访问原目录） */
  extraRoots?: string[];
  recentWorkspaces: string[];
  experts: ExpertConfig[];
  expertId: string;
  onExpertChange: (v: string) => void;
  /** 可通过 @ 召唤的 Bot 列表 */
  bots?: BotInfo[];
  /** 通过 @ 单轮召唤的 Bot ID（仅本次发送生效，发送后自动清空） */
  turnBotId?: string;
  onTurnBotChange?: (v: string) => void;
  /** 可通过 / 召唤的本机 Skills 列表 */
  skills?: LocalSkillView[];
  /** 通过 / 单轮召唤的 Skill ID 列表（仅本次发送生效，发送后自动清空） */
  turnSkillIds?: string[];
  onTurnSkillsChange?: (ids: string[]) => void;
  onRefreshSkills?: () => void;
  models: LogicalModel[];
  taskModels: TaskModelOption[] | null;
  modelId: string;
  modelName?: string;
  onModelChange: (v: string) => void;
  onManageModels: () => void;
  /** new = 派发新任务（可选隔离模式）；followUp = 同任务续跑（目录/隔离已锁定） */
  mode: "new" | "followUp";
  /** 当前任务 id：设置页开启「显示上下文用量」时用于查询该任务的 token 消耗 */
  taskId?: string | null;
  isolation: "local" | "worktree";
  onIsolationChange: (v: "local" | "worktree") => void;
  /** 生成产物交付方式：workspace = 直接写入项目目录（外部编辑器可见）；session = 仅保存在本机会话 */
  artifactDeliveryMode?: ArtifactDeliveryMode;
  onArtifactDeliveryModeChange?: (mode: ArtifactDeliveryMode) => void;
  /** 当前沙箱权限档位（引擎全局设置，对后续任务与命令立即生效） */
  sandboxMode: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  permissionSettingsReady: boolean;
  canResumeWithFullAccess?: boolean;
  permissionSettingsBusy: boolean;
  onSandboxModeChange: (mode: SandboxMode) => void;
  onApprovalPolicyChange?: (policy: ApprovalPolicy) => void;
  onOpenApprovalSettings: () => void;
  branchName?: string | null;
  /** followUp 模式下任务是否执行中：执行中显示停止键 */
  running?: boolean;
  onStop?: () => void;
  /** 执行中是否允许提交（进入排队，本轮结束后自动续跑；由引擎设置「追问行为」决定是否接受） */
  queueWhileRunning?: boolean;
  /** 已上传的图片附件（派发 / 续跑时随任务提交给视觉模型分析） */
  attachments?: PendingAttachment[];
  attaching?: boolean;
  onAttach?: (files: File[]) => void;
  onRemoveAttachment?: (id: string) => void;
  /** 右侧工作面板是否展开：输入框宽度随对话区自适应（缺省保持经典 760 宽） */
  dockOpen?: boolean;
}

/** Codex 式底部输入框：圆角卡片 + 工具条（本地目录 / 专家 / 模型）+ 黑色圆形发送键 */
export function Composer(props: ComposerProps) {
  const {
    value,
    onChange,
    onSubmit,
    submitting,
    disabled,
    placeholder,
    workspace,
    onWorkspaceChange,
    onRegisterProject,
    extraRoots = [],
    recentWorkspaces,
    experts,
    expertId,
    onExpertChange,
    bots = [],
    turnBotId = "",
    onTurnBotChange,
    skills = [],
    turnSkillIds = [],
    onTurnSkillsChange,
    onRefreshSkills,
    models,
    taskModels,
    modelId,
    modelName,
    onModelChange,
    onManageModels,
    mode,
    taskId,
    isolation,
    onIsolationChange,
    artifactDeliveryMode,
    onArtifactDeliveryModeChange,
    sandboxMode,
    approvalPolicy,
    permissionSettingsReady,
    canResumeWithFullAccess,
    permissionSettingsBusy,
    onSandboxModeChange,
    onApprovalPolicyChange,
    onOpenApprovalSettings,
    branchName,
    running,
    onStop,
    queueWhileRunning,
    attachments = [],
    attaching,
    onAttach,
    onRemoveAttachment,
    dockOpen
  } = props;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const { prefs } = usePrefs();
  const sendShortcut = prefs.sendShortcut;
  const [dragOver, setDragOver] = useState(false);
  /** 当前任务的用量明细（usage.stats，按 taskId 过滤）；null 表示不展示或尚未取到 */
  const [contextUsage, setContextUsage] = useState<UsageStats | null>(null);
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus>(getVoiceStatus);
  const voiceState = voiceStatus.state;
  const voiceError = voiceStatus.error;
  const voiceRetryable = voiceStatus.retryable;
  /** 点击缩略图预览大图时的附件 id（Esc / 点击遮罩关闭） */
  const [previewId, setPreviewId] = useState<string | null>(null);
  /** 「选择项目目录」弹窗；确认期间禁用关闭，避免重复注册 */
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [projectSaving, setProjectSaving] = useState(false);
  const [summonTrigger, setSummonTrigger] = useState<SummonTriggerMatch | null>(null);
  const [summonIndex, setSummonIndex] = useState(0);

  // 语音输入：订阅录音状态；热键识别结果通过事件注入（别的输入框有焦点时不抢）
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  useEffect(() => subscribeVoiceStatus(setVoiceStatus), []);
  // 语音能力层清理：组件卸载时释放麦克风流与录音实例
  useEffect(() => () => disposeVoice(), []);
  useEffect(() => {
    const onVoice = (event: Event) => {
      const text = (event as CustomEvent<{ text?: string }>).detail?.text;
      if (!text) return;
      const active = document.activeElement;
      const focusedHere = active === textareaRef.current;
      const otherInput =
        !focusedHere && active instanceof HTMLElement && (active.tagName === "TEXTAREA" || active.tagName === "INPUT");
      if (otherInput) return;
      const current = latest.current.value;
      latest.current.onChange(current ? `${current} ${text}` : text);
    };
    window.addEventListener("myagent:voice-text", onVoice);
    return () => window.removeEventListener("myagent:voice-text", onVoice);
  }, []);

  const toggleVoice = async () => {
    if (voiceState === "recording") {
      const text = await stopRecording();
      if (text) onChange(value ? `${value} ${text}` : text);
    } else if (voiceState !== "transcribing" && voiceState !== "starting") {
      await startRecording();
    }
  };

  // 设置页「显示上下文用量」：按任务 id 查本机 usage_logs，任务状态变化时刷新
  useEffect(() => {
    if (!prefs.showContextUsage || !taskId || disabled) {
      setContextUsage(null);
      return;
    }
    let cancelled = false;
    void daemonRpc
      .request<UsageStats>("usage.stats", { days: 365, taskId })
      .then((stats) => {
        if (!cancelled) setContextUsage(stats);
      })
      .catch(() => {
        if (!cancelled) setContextUsage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [prefs.showContextUsage, taskId, disabled, running]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const resize = () => {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    };
    resize();
    // 容器宽度变化（开关变更面板 / 窗口缩放）时重新测量，避免高度卡死
    const observer = new ResizeObserver(resize);
    if (el.parentElement) observer.observe(el.parentElement);
    return () => observer.disconnect();
  }, [value]);

  const hasImages = attachments.some(isImageAttachment);
  const previewAttachment = attachments.find((a) => a.id === previewId && isImageAttachment(a)) ?? null;
  useEffect(() => {
    if (!previewId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewId]);
  const selectedModel = taskModels?.find((model) => model.id === modelId);
  /** 上下文窗口上限：优先取个人通道声明的窗口，否则回落到逻辑模型的声明窗口；都没有则不显示 */
  const contextWindow =
    selectedModel?.personal?.contextWindow ??
    models.find((model) => model.id === (selectedModel?.logicalModelId ?? modelId))?.contextWindow;
  const autoAvailable = taskModels?.some((model) =>
    ((model.source === "official" && model.priceTier !== "premium") || model.providerId) && !modelUnavailableReason(model, hasImages));
  const autoUnavailable = hasImages ? "暂无可自动选择的识图模型，请手动选择" : "暂无可自动选择的模型，请手动选择或添加模型";
  // A direct local Git instruction is resolved by the daemon before model selection.
  const gitCommand = workspace.trim() && !expertId && !turnBotId && !turnSkillIds.length &&
    !attachments.length && parseGitConversationCommand(value);
  const modelIssue = taskModels === null || gitCommand ? undefined
    : !modelId ? (autoAvailable ? undefined : autoUnavailable)
    : selectedModel ? modelUnavailableReason(selectedModel, hasImages) : "所选模型已不可用，请重新选择";

  // 确认只针对本次派发、当前选定的目录，不能随记住的附加目录自动沿用。
  const rootSelection = mode === "new" && isolation === "worktree" && workspace.trim() && extraRoots.length > 0
    ? JSON.stringify([workspace, ...extraRoots]) : null;
  const [confirmedRoots, setConfirmedRoots] = useState<string | null>(null);
  const hasDraft = value.trim().length > 0 || attachments.length > 0;
  const canQueue = mode === "followUp" && Boolean(running) && Boolean(queueWhileRunning);
  const canSend =
    !disabled &&
    !permissionSettingsBusy &&
    !submitting &&
    !attaching &&
    !modelIssue &&
    (!rootSelection || confirmedRoots === rootSelection) &&
    (!running || canQueue) &&
    hasDraft;
  const submit = () => {
    if (!canSend) return;
    onSubmit(Boolean(rootSelection && confirmedRoots === rootSelection));
    setConfirmedRoots(null);
  };
  /**
   * 三合一操作键：发送 / 停止生成 / 语音识别共用同一个按钮。
   * 状态推导见 lib/composer-control.ts（idle 有内容=发送、空输入=语音入口；streaming=停止生成；recording=录音识别）。
   */
  const action = composerAction({
    busy: mode === "followUp" && Boolean(running),
    voice: voiceState,
    canSend,
    submitting,
    hasDraft,
    locked: Boolean(disabled)
  });
  const sendLabel = mode === "followUp" ? t("composer.action.followUp") : t("composer.action.dispatch");
  const actionLabel =
    voiceState === "recording"
      ? t("voice.action.stop")
      : voiceState === "starting"
        ? t("voice.starting")
        : voiceState === "transcribing"
          ? t("voice.transcribing")
          : action.state === "streaming"
            ? t("composer.action.stop")
            : action.icon === "mic"
              ? t("voice.record")
              : sendLabel;
  const handleAction = () => {
    if (action.voice) {
      void toggleVoice();
      return;
    }
    if (action.state === "streaming") {
      onStop?.();
      return;
    }
    submit();
  };

  /** 弹窗确认：未选主目录时作为主目录，否则加入附加根；同时注册到侧栏项目 */
  const confirmProjectFolder = async ({ path, name, additional = [] }: { path: string; name: string; additional?: string[] }) => {
    setProjectSaving(true);
    try {
      const picked = uniqueFolders([path, ...additional]);
      for (const folder of picked) await onRegisterProject?.(folder, folder === path ? name : undefined);
      const [primary, ...extra] = uniqueFolders([workspace, ...extraRoots, ...picked]);
      onWorkspaceChange(primary, extra);
      setProjectDialogOpen(false);
    } finally {
      setProjectSaving(false);
    }
  };

  const removeRoot = (path: string) => {
    const [primary, ...extra] = rootPaths.filter(p => p !== path);
    onWorkspaceChange(primary ?? "", extra);
  };

  const promoteRoot = (path: string) => {
    onWorkspaceChange(path, rootPaths.filter(p => p !== path));
  };

  const summonSkills = summonTrigger?.trigger === "/" ? rankSummonSkills(skills, summonTrigger.query) : [];
  const summonBots = summonTrigger?.trigger === "@" ? rankSummonBots(bots, summonTrigger.query) : [];
  const summonCount = summonTrigger?.trigger === "/" ? summonSkills.length : summonBots.length;

  useEffect(() => {
    setSummonIndex(0);
  }, [summonTrigger?.trigger, summonTrigger?.query]);

  const syncSummonTrigger = (nextText: string, caret: number | null | undefined) => {
    if (caret == null) {
      setSummonTrigger(null);
      return;
    }
    const matched = detectSummonTrigger(nextText, caret);
    if (!matched) {
      setSummonTrigger(null);
      return;
    }
    if (matched.trigger === "/" && !onTurnSkillsChange) {
      setSummonTrigger(null);
      return;
    }
    if (matched.trigger === "@" && !onTurnBotChange) {
      setSummonTrigger(null);
      return;
    }
    setSummonTrigger(matched);
  };

  const applySummonSkill = (skill: LocalSkillView) => {
    if (!summonTrigger) return;
    const stripped = stripSummonTrigger(value, summonTrigger);
    onChange(stripped.text);
    if (!turnSkillIds.includes(skill.id)) {
      onTurnSkillsChange?.([...turnSkillIds, skill.id]);
    }
    setSummonTrigger(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(stripped.caret, stripped.caret);
      }
    });
  };

  const applySummonBot = (bot: BotInfo) => {
    if (!summonTrigger) return;
    const stripped = stripSummonTrigger(value, summonTrigger);
    onChange(stripped.text);
    onTurnBotChange?.(bot.id);
    setSummonTrigger(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(stripped.caret, stripped.caret);
      }
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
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
    if (!shouldSendPrompt(e.nativeEvent, sendShortcut, value)) return;
    e.preventDefault();
    submit();
  };

  const pickAttachments = (files: File[]) => {
    if (files.length > 0 && !disabled && !attaching) onAttach?.(files);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const files = extractClipboardUploadFiles(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      pickAttachments(files);
    }
  };

  const boundExpert = expertId ? experts.find((x) => x.id === expertId) : undefined;
  const turnBot = turnBotId ? bots.find((x) => x.id === turnBotId) : undefined;
  const turnSkills = turnSkillIds
    .map((id) => skills.find((s) => s.id === id))
    .filter((s): s is LocalSkillView => Boolean(s));
  const expertLabel = boundExpert?.name ?? (expertId || t("team.assistant"));
  const [expertQuery, setExpertQuery] = useState("");
  const expertGroups = groupExpertsByDomain(filterExperts(experts, expertQuery));
  const modelLabel = modelId
    ? (selectedModel ? taskModelName(selectedModel) : models.find((m) => m.id === modelId)?.displayName ?? modelName ?? "已选模型")
    : "Auto";
  // 路径 chip 收敛：附加目录不再逐个铺成一行 chip，只在主目录后标注「+N 目录」，
  // 明细与增删/设为主目录都在「项目目录」菜单里完成，避免多根工作区把输入框顶部堆满。
  const extraRootCount = extraRoots.length;
  const rootPaths = workspace.trim() ? [workspace.trim(), ...extraRoots] : extraRoots;
  const rootsTitle = rootPaths.length > 0 ? rootPaths.join("\n") : t("composer.pickFolderTitle");
  const rootLabel = workspace.trim() ? baseName(workspace) : t("composer.pickFolder");
  const rootsBadge = extraRootCount > 0 ? t("composer.extraRootsBadge", { count: extraRootCount }) : "";
  const isolationLabel = isolation === "worktree" ? t("composer.isolationWorktree") : t("composer.isolationLocal");

  // 与对话区共用同一栏宽：右侧面板展开收窄到 700，收起回到 880
  const widthClass = chatColumnMax(Boolean(dockOpen));

  return (
    <div className={`oc-compose-wrap mx-auto w-full ${widthClass}`} data-mode={mode}>
      {/* 上下文 chip 行（Codex 式）：项目目录（含附加目录计数）/ 执行专家 */}
      <div className="oc-context flex flex-wrap items-center gap-1.5">
        {mode === "followUp" ? (
          <>
            <span
              className="flex h-7 min-w-0 max-w-[240px] items-center gap-1.5 rounded-full bg-hover/70 px-2.5 text-[12px] text-fg-muted"
              title={rootsTitle}
            >
              <Folder size={13} className="shrink-0" />
              <span className="truncate">
                {workspace.trim() ? (isolation === "worktree" ? branchName ?? baseName(workspace) : baseName(workspace))
                  : t("composer.permission.noActiveRoot")}
              </span>
              {workspace.trim() && extraRootCount > 0 && <span className="shrink-0 text-[11px] text-fg-faint">{rootsBadge}</span>}
            </span>
            {workspace.trim() && (
              <span
                className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-[11px] font-medium ${
                  isolation === "local" ? "bg-green-bg/60 text-green" : "bg-subtle text-fg-muted"
                }`}
                title={isolation === "local" ? t("composer.isolationLocalDesc") : t("composer.isolationWorktreeDesc")}
              >
                {isolation === "local" ? <Monitor size={11} aria-hidden /> : <GitBranch size={11} aria-hidden />}
                <span>{isolationLabel}</span>
              </span>
            )}
          </>
        ) : (
          <Picker
            variant="chip"
            icon={<Folder size={13} />}
            label={rootsBadge ? `${rootLabel} ${rootsBadge}` : rootLabel}
            title={workspace.trim() ? `${rootsTitle}\n${isolationLabel}` : t("composer.pickFolderTitle")}
          >
            {(close) => (
              <div className="p-1">
                <div className="px-2 pt-1 pb-1.5 text-[11px] text-fg-faint">{t("composer.workspaceRoots")}</div>
                <button
                  type="button"
                  className="mb-1 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-fg hover:bg-hover"
                  onClick={() => {
                    close();
                    setProjectDialogOpen(true);
                  }}
                >
                  <FolderPlus size={13} className="shrink-0 text-fg-faint" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{t("composer.pickFolder")}</span>
                    <span className="block truncate text-[11px] text-fg-faint">{t("composer.pickFolderHint")}</span>
                  </span>
                </button>
                {workspace.trim() && (
                  <div className="flex items-center gap-1 rounded-lg bg-active px-2 py-1.5 text-[12.5px] text-fg">
                    <Folder size={13} className="shrink-0 text-fg-faint" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate" title={workspace}>{baseName(workspace)}</span>
                      <span className="block truncate text-[11px] text-fg-faint" title={workspace}>{workspace}</span>
                    </span>
                    <span className="shrink-0 text-[11px] text-fg-faint">{t("composer.primaryRoot")}</span>
                    <button
                      type="button"
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg"
                      title={t("composer.removeRoot")}
                      onClick={() => removeRoot(workspace.trim())}
                    >
                      <X size={12} />
                    </button>
                  </div>
                )}
                {extraRoots.map((p) => (
                  <div key={p} className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-[12.5px] text-fg hover:bg-hover">
                    <Folder size={13} className="shrink-0 text-fg-faint" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate" title={p}>{baseName(p)}</span>
                      <span className="block truncate text-[11px] text-fg-faint" title={p}>{p}</span>
                    </span>
                    <button
                      type="button"
                      className="shrink-0 rounded px-1 text-[11px] text-fg-faint hover:bg-hover hover:text-fg"
                      title={t("composer.makePrimary")}
                      onClick={() => promoteRoot(p)}
                    >
                      {t("composer.makePrimary")}
                    </button>
                    <button
                      type="button"
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg"
                      title={t("composer.removeRoot")}
                      onClick={() => removeRoot(p)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
                <div className="px-2 pt-1.5 pb-1 text-[11px] text-fg-faint">{t("composer.isolationSection")}</div>
                <MenuItem
                  icon={<Monitor size={13} className="shrink-0 text-fg-faint" />}
                  primary={t("composer.isolationLocal")}
                  sub={t("composer.isolationLocalDesc")}
                  selected={isolation === "local"}
                  onClick={() => {
                    onIsolationChange("local");
                    close();
                  }}
                />
                <MenuItem
                  icon={<GitBranch size={13} className="shrink-0 text-fg-faint" />}
                  primary={t("composer.isolationWorktree")}
                  sub={t("composer.isolationWorktreeDesc")}
                  selected={isolation === "worktree"}
                  onClick={() => {
                    onIsolationChange("worktree");
                    close();
                  }}
                />
                {recentWorkspaces.length > 0 && <div className="px-2 pt-1.5 pb-1 text-[11px] text-fg-faint">{t("composer.recentProjects")}</div>}
                {recentWorkspaces.map((p) => (
                  <div className="flex items-center gap-1" key={p}>
                    <MenuItem
                      icon={<Folder size={13} className="text-fg-faint" />}
                      primary={baseName(p)}
                      sub={p}
                      selected={p === workspace}
                      onClick={() => {
                        if (rootPaths.includes(p)) promoteRoot(p);
                        else onWorkspaceChange(p, []);
                        close();
                      }}
                    />
                    {workspace && !rootPaths.includes(p) && (
                      <button type="button" className="shrink-0 rounded p-1.5 text-fg-muted hover:bg-hover"
                        title={t("composer.addRoot", { name: baseName(p) })}
                        onClick={() => onWorkspaceChange(workspace, [...extraRoots, p])}>
                        <FolderPlus size={18} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Picker>
        )}
        {/* Codex 式显式 Local / Worktree 切换：一眼看清是否直连原目录（Cursor 实时可见）或隔离工作树 */}
        {mode === "new" && workspace.trim() && (
          <div
            role="group"
            aria-label={t("composer.isolationSection")}
            data-isolation-switcher
            className="inline-flex h-7 shrink-0 items-center rounded-full bg-subtle p-0.5 text-[11.5px]"
          >
            <button
              type="button"
              aria-pressed={isolation === "local"}
              title={t("composer.isolationLocalDesc")}
              onClick={() => onIsolationChange("local")}
              className={`inline-flex h-6 items-center gap-1 rounded-full px-2 transition-colors ${
                isolation === "local" ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
              }`}
            >
              <Monitor size={11.5} aria-hidden />
              <span>{t("composer.isolationLocal")}</span>
            </button>
            <button
              type="button"
              aria-pressed={isolation === "worktree"}
              title={t("composer.isolationWorktreeDesc")}
              onClick={() => onIsolationChange("worktree")}
              className={`inline-flex h-6 items-center gap-1 rounded-full px-2 transition-colors ${
                isolation === "worktree" ? "bg-surface font-medium text-fg shadow-xs" : "text-fg-muted hover:text-fg"
              }`}
            >
              <GitBranch size={11.5} aria-hidden />
              <span>{t("composer.isolationWorktree")}</span>
            </button>
          </div>
        )}
        {workspace.trim() && artifactDeliveryMode && onArtifactDeliveryModeChange && (
          <button
            type="button"
            data-artifact-delivery-toggle
            aria-pressed={artifactDeliveryMode === "workspace"}
            title={
              artifactDeliveryMode === "workspace"
                ? t("composer.artifactDelivery.workspaceDesc")
                : t("composer.artifactDelivery.sessionDesc")
            }
            onClick={() => onArtifactDeliveryModeChange(artifactDeliveryMode === "workspace" ? "session" : "workspace")}
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5 text-[11.5px] transition-colors ${
              artifactDeliveryMode === "workspace"
                ? "bg-hover/80 text-fg hover:bg-active"
                : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
            }`}
          >
            <FileOutput size={12} aria-hidden />
            <span>
              {artifactDeliveryMode === "workspace"
                ? t("composer.artifactDelivery.workspace")
                : t("composer.artifactDelivery.session")}
            </span>
          </button>
        )}
        {!turnBot && (
          <div className="inline-flex items-center gap-0.5">
            <Picker
              variant="chip"
              icon={<Bot size={13} className={expertId ? "text-amber" : undefined} />}
              label={expertLabel}
              title={expertId ? t("team.bound", { name: expertLabel }) : t("team.bind")}
              menuClassName="w-[360px] max-w-[calc(100vw-32px)]"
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
                    selected={!expertId}
                    icon={<Sparkles size={13} className="text-fg-muted" />}
                    onClick={() => {
                      onExpertChange("");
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
                          selected={ex.id === expertId}
                          onClick={() => {
                            onExpertChange(ex.id);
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
            {expertId && (
              <button
                type="button"
                className="flex h-6 w-6 items-center justify-center rounded-full text-fg-faint hover:bg-hover hover:text-fg"
                title={t("team.unbind")}
                aria-label={t("team.unbind")}
                onClick={() => onExpertChange("")}
              >
                <X size={12} />
              </button>
            )}
          </div>
        )}
        {turnBot && (
          <TurnBotBadge bot={turnBot} onClear={() => onTurnBotChange?.("")} />
        )}
        <TurnSkillBadges
          skills={turnSkills}
          onRemove={(id) => onTurnSkillsChange?.(turnSkillIds.filter((item) => item !== id))}
        />
      </div>
    <div
      className="oc-composer relative oc-field"
      data-dragging={dragOver || undefined}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        pickAttachments(Array.from(e.dataTransfer.files));
      }}
    >
      {(attachments.length > 0 || attaching) && (
        <div className="flex flex-wrap gap-1.5 pb-2">
          {attachments.map((a) => isImageAttachment(a) ? (
            <span
              className="relative inline-flex h-[52px] w-[52px] items-center justify-center overflow-hidden rounded-lg bg-hover"
              key={a.id}
              title={`${a.name}（点击预览）`}
            >
              <button
                type="button"
                className="h-full w-full cursor-zoom-in"
                title="预览图片"
                onClick={() => setPreviewId(a.id)}
              >
                <img src={a.dataURL} alt={a.name} className="h-full w-full object-cover" />
              </button>
              <button
                type="button"
                className="absolute top-0.5 right-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/60 text-white"
                title="移除图片"
                onClick={() => onRemoveAttachment?.(a.id)}
              >
                <X size={10} />
              </button>
            </span>
          ) : <DocumentDraftChip key={a.id} file={a} onRemove={() => onRemoveAttachment?.(a.id)} />)}
          {attaching && (
            <span aria-label="正在上传附件" role="status" className="inline-flex h-[52px] w-[52px] items-center justify-center rounded-lg bg-hover text-fg-muted">
              <Loader2 size={14} className="animate-spin" />
            </span>
          )}
        </div>
      )}
      {previewAttachment && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-6"
          role="dialog"
          aria-modal="true"
          onClick={() => setPreviewId(null)}
        >
          <img
            src={previewAttachment.dataURL}
            alt={previewAttachment.name}
            className="max-h-full max-w-full rounded-lg shadow-lg"
            onClick={(e) => e.stopPropagation()}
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
      <PromptTextarea
        fieldRef={textareaRef}
        prediction={prefs.showSuggestedPrompts && !submitting && !running && !summonTrigger &&
          !turnBotId && !turnSkillIds.length && !attachments.length && !attaching &&
          voiceState !== "recording" && voiceState !== "transcribing" && voiceState !== "starting" ? props.prediction : null}
        onAccept={onChange}
        rows={1}
        className="max-h-[200px] min-h-[40px] w-full resize-none oc-field-inner oc-composer-input px-1 py-0.5 text-[14px] leading-[1.5] text-fg disabled:opacity-50"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => {
          onChange(e.target.value);
          syncSummonTrigger(e.target.value, e.target.selectionStart);
        }}
        onClick={(e) => syncSummonTrigger(e.currentTarget.value, e.currentTarget.selectionStart)}
        onKeyUp={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            syncSummonTrigger(e.currentTarget.value, e.currentTarget.selectionStart);
          }
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
      />
      <div className="oc-composer-tools">
        <input
          ref={imageInputRef}
          type="file"
          accept={COMPOSER_ATTACHMENT_ACCEPT}
          multiple
          className="hidden"
          onChange={(e) => {
            pickAttachments(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        {/* 左组：附件 + 执行权限（不放语音，整条工具栏只有一个语音入口） */}
        <div className="oc-tools-group" data-side="start">
          <button
            type="button"
            className="oc-tool-btn flex shrink-0 items-center justify-center text-fg-muted hover:bg-hover disabled:opacity-50"
            title={attachments.length >= MAX_COMPOSER_ATTACHMENTS ? "每条消息最多 4 个附件" : COMPOSER_ATTACHMENT_HINT}
            aria-label={COMPOSER_ATTACHMENT_LABEL}
            disabled={disabled || attaching || attachments.length >= MAX_COMPOSER_ATTACHMENTS}
            onClick={() => imageInputRef.current?.click()}
          >
            {attaching ? <Loader2 size={13} className="animate-spin" /> : <Plus size={18} />}
          </button>

          <ExecutionPermissions mode={sandboxMode} approval={approvalPolicy}
            conversation={mode === "followUp" && taskId ? { kind: "task", id: taskId } : undefined}
            canResumeWithFullAccess={canResumeWithFullAccess}
            ready={permissionSettingsReady} disabled={Boolean(disabled || permissionSettingsBusy)}
            roots={workspace.trim() ? [...new Set(rootPaths)] : []}
            followUp={mode === "followUp"}
            onChange={onSandboxModeChange}
            onPolicyChange={onApprovalPolicyChange}
            onOpenApprovalSettings={onOpenApprovalSettings} />
        </div>

        {/* 右组：模型选择 + 用量 + 三合一操作键（发送 / 停止生成 / 录音识别共用这一个按钮） */}
        <div className="oc-tools-group" data-side="end">
          <div className="oc-model"><TaskModelPicker title="选择任务模型" label={modelLabel} modelId={modelId} models={models}
            taskModels={taskModels} hasImages={hasImages} onChange={onModelChange} onManage={onManageModels}
            autoIssue={taskModels !== null && !autoAvailable ? autoUnavailable : undefined} /></div>

          {contextUsage && <ContextUsageEntry usage={contextUsage} contextWindow={contextWindow} />}

          <ComposerActionButton action={action} label={actionLabel} onClick={handleAction} />
        </div>
      </div>
      {action.state === "streaming" && canSend && (
        <p className="mt-1 px-1 text-[11.5px] text-fg-muted" role="status">{t("general.followUp.queueHint")}</p>
      )}
      {mode === "new" && !workspace.trim() && (
        <p className="mt-1 px-1 text-[11.5px] text-fg-muted">{t("composer.separateFolder")}</p>
      )}
      {rootSelection && !disabled && (
        <label className="mt-1 flex items-start gap-2 px-1 text-[11.5px] text-amber">
          <ChoiceCheck checked={confirmedRoots === rootSelection}
            onChange={isChecked => setConfirmedRoots(isChecked ? rootSelection : null)} />
          <span className="break-all">{t("composer.extraRootRisk")} · {extraRoots.join(" · ")}</span>
        </label>
      )}
      {hasDraft && modelIssue && !disabled && !running && <p className="mt-1 px-1 text-[11.5px] text-fg-muted" role="status">{modelIssue}</p>}
      {voiceError && (
        <p className="oc-voice-error flex flex-wrap items-center gap-2 px-1" role="status" aria-live="polite">
          <span>{voiceError}</span>
          {voiceRetryable && !disabled && (
            <button
              type="button"
              className="oc-voice-retry shrink-0 rounded-md px-1.5 py-0.5 font-medium"
              onClick={() => void toggleVoice()}
            >
              {t("voice.retry")}
            </button>
          )}
        </p>
      )}
      </div>
      <ProjectPickerDialog
        open={projectDialogOpen}
        mode="select"
        busy={projectSaving}
        onClose={() => {
          if (!projectSaving) setProjectDialogOpen(false);
        }}
        onConfirm={confirmProjectFolder}
      />
    </div>
  );
}
