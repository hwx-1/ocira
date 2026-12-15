import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, Bot, Folder, FolderPlus, GitBranch, ImagePlus, Loader2, Mic, Monitor, Pencil, Settings2, ShieldAlert, ShieldCheck, Sparkles, Square, X } from "lucide-react";
import type { BotInfo, ExpertConfig, LocalSkillView, LogicalModel, SandboxMode, TaskModelOption, UsageStats } from "@myagent/protocol-sdk";
import { MODEL_GROUPS, modelUnavailableReason, taskModelName } from "../lib/task-models";
import { usePrefs } from "../hooks/usePrefs";
import { daemonRpc } from "../lib/daemon-rpc";
import { t } from "../lib/i18n";
import { getVoiceState, startRecording, stopRecording, subscribeVoice, type VoiceState } from "../lib/voice";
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
import { composerControl } from "../lib/composer-control";
import { chatColumnMax } from "../lib/layout-column";
import { ProjectPickerDialog } from "./ProjectPickerDialog";
import { SummonMenu, TurnBotBadge, TurnSkillBadges } from "./SummonMenu";
import { MenuItem, Picker } from "./Picker";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { PersonalModelEditorModal } from "./PersonalModelEditorModal";
import { taskModelBrand } from "../lib/model-brand";
import { isPersonalModelId } from "../lib/personal-model";

export interface PendingAttachment {
  id: string;
  name: string;
  dataURL: string;
}

export interface ComposerProps {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  submitting: boolean;
  disabled?: boolean;
  placeholder: string;
  workspace: string;
  onWorkspaceChange: (v: string) => void;
  /** 将选中的文件夹注册到侧栏项目列表（名称可自定义，不改动磁盘目录名） */
  onRegisterProject?: (path: string, name?: string) => Promise<unknown>;
  /** 附加根：与主目录共同访问的其它本机文件夹（各自独立 Git 仓库，直接访问原目录） */
  extraRoots?: string[];
  onExtraRootsChange?: (roots: string[]) => void;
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
  /** 当前沙箱权限档位（引擎全局设置，对后续任务与命令立即生效） */
  sandboxMode: SandboxMode;
  onSandboxModeChange: (mode: SandboxMode) => void;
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
    onExtraRootsChange,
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
    sandboxMode,
    onSandboxModeChange,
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
  const [contextTokens, setContextTokens] = useState<number | null>(null);
  const [voiceState, setVoiceState] = useState<VoiceState>(getVoiceState());
  const [voiceError, setVoiceError] = useState<string | null>(null);
  /** 点击缩略图预览大图时的附件 id（Esc / 点击遮罩关闭） */
  const [previewId, setPreviewId] = useState<string | null>(null);
  /** 「选择项目目录」弹窗；确认期间禁用关闭，避免重复注册 */
  const [projectDialogOpen, setProjectDialogOpen] = useState(false);
  const [projectSaving, setProjectSaving] = useState(false);
  const [summonTrigger, setSummonTrigger] = useState<SummonTriggerMatch | null>(null);
  const [summonIndex, setSummonIndex] = useState(0);
  /** 正在编辑的自建模型（模型列表里的铅笔按钮） */
  const [editingPersonal, setEditingPersonal] = useState<{ logicalModelId: string; taskModel?: TaskModelOption } | null>(null);

  // 语音输入：订阅录音状态；热键识别结果通过事件注入（别的输入框有焦点时不抢）
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };
  useEffect(
    () =>
      subscribeVoice((state, message) => {
        setVoiceState(state);
        setVoiceError(state === "error" ? message ?? "语音输入失败" : null);
      }),
    []
  );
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
    } else if (voiceState !== "transcribing") {
      await startRecording();
    }
  };

  // 设置页「显示上下文用量」：按任务 id 查本机 usage_logs，任务状态变化时刷新
  useEffect(() => {
    if (!prefs.showContextUsage || !taskId || disabled) {
      setContextTokens(null);
      return;
    }
    let cancelled = false;
    void daemonRpc
      .request<UsageStats>("usage.stats", { days: 365, taskId })
      .then((stats) => {
        if (!cancelled) setContextTokens(stats.totals.inputTokens + stats.totals.outputTokens);
      })
      .catch(() => {
        if (!cancelled) setContextTokens(null);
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

  const hasImages = attachments.length > 0;
  const previewAttachment = attachments.find((a) => a.id === previewId) ?? null;
  useEffect(() => {
    if (!previewId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewId]);
  const selectedModel = taskModels?.find((model) => model.id === modelId);
  const autoAvailable = taskModels?.some((model) =>
    model.source === "official" && model.priceTier !== "premium" && !modelUnavailableReason(model, hasImages));
  const autoUnavailable = hasImages ? "暂无支持图片的官方模型，请手动选择" : "暂无可用官方模型，请手动选择或添加模型";
  const modelIssue = taskModels === null ? undefined
    : !modelId ? (autoAvailable ? undefined : autoUnavailable)
    : selectedModel ? modelUnavailableReason(selectedModel, hasImages) : "所选模型已不可用，请重新选择";

  const hasDraft = value.trim().length > 0 || attachments.length > 0;
  const canQueue = mode === "followUp" && Boolean(running) && Boolean(queueWhileRunning);
  const canSend =
    !disabled &&
    !submitting &&
    !attaching &&
    !modelIssue &&
    (!running || canQueue) &&
    hasDraft;
  /** 发送键与停止键合并为一个（Codex 风格）：空闲发送，执行中始终停止（回车只把内容加入等待队列） */
  const control = composerControl({ busy: mode === "followUp" && Boolean(running) });

  /** 弹窗确认：未选主目录时作为主目录，否则加入附加根；同时注册到侧栏项目 */
  const confirmProjectFolder = async ({ path, name }: { path: string; name: string }) => {
    setProjectSaving(true);
    try {
      await onRegisterProject?.(path, name);
      const primary = workspace.trim();
      if (!primary) {
        onWorkspaceChange(path);
      } else if (primary !== path && !extraRoots.includes(path)) {
        onExtraRootsChange?.([...extraRoots, path]);
      }
      setProjectDialogOpen(false);
    } finally {
      setProjectSaving(false);
    }
  };

  /** 移除根目录：移除主目录时由剩余第一个附加根顶替 */
  const removeRoot = (path: string) => {
    if (path !== workspace.trim()) {
      onExtraRootsChange?.(extraRoots.filter((p) => p !== path));
      return;
    }
    const [next, ...rest] = extraRoots;
    onWorkspaceChange(next ?? "");
    onExtraRootsChange?.(rest);
  };

  /** 附加根提升为主目录，原主目录降为附加根 */
  const promoteRoot = (path: string) => {
    const primary = workspace.trim();
    const rest = extraRoots.filter((p) => p !== path);
    onWorkspaceChange(path);
    onExtraRootsChange?.(primary ? [primary, ...rest] : rest);
  };

  const showExtraRootRisk = mode === "new" && isolation === "worktree" && extraRoots.length > 0;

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
    if (canSend) onSubmit();
  };

  const pickImages = (files: File[]) => {
    const remaining = Math.max(0, 4 - attachments.length);
    const images = files.filter((f) => f.type.startsWith("image/")).slice(0, remaining);
    if (images.length > 0) onAttach?.(images);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.some((f) => f.type.startsWith("image/"))) {
      e.preventDefault();
      pickImages(files);
    }
  };

  const boundExpert = expertId ? experts.find((x) => x.id === expertId) : undefined;
  const turnBot = turnBotId ? bots.find((x) => x.id === turnBotId) : undefined;
  const turnSkills = turnSkillIds
    .map((id) => skills.find((s) => s.id === id))
    .filter((s): s is LocalSkillView => Boolean(s));
  const expertLabel = boundExpert?.name ?? (expertId || "默认助手");
  const [expertQuery, setExpertQuery] = useState("");
  const expertGroups = groupExpertsByDomain(filterExperts(experts, expertQuery));
  const modelLabel = modelId
    ? (selectedModel ? taskModelName(selectedModel) : models.find((m) => m.id === modelId)?.displayName ?? modelName ?? "已选模型")
    : "Auto";
  const permissionOptions: Array<{ value: SandboxMode; label: string; desc: string }> = [
    { value: "read-only", label: t("general.permission.readOnly"), desc: t("composer.permission.readOnlyDesc") },
    { value: "workspace-write", label: t("general.permission.workspaceWrite"), desc: t("composer.permission.workspaceWriteDesc") },
    { value: "full-access", label: t("general.permission.fullAccess"), desc: t("composer.permission.fullAccessDesc") }
  ];
  const permissionLabel = permissionOptions.find((option) => option.value === sandboxMode)?.label ?? t("general.permission.workspaceWrite");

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
    <div
      className={`relative mx-auto w-full ${widthClass} rounded-[20px] px-3 pt-2.5 pb-2 transition-all focus-within:bg-surface focus-within:shadow-[0_6px_28px_rgba(15,23,42,0.08)] focus-within:ring-1 focus-within:ring-line-strong ${
        dragOver ? "bg-surface ring-1 ring-accent" : "bg-subtle"
      }`}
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
        pickImages(Array.from(e.dataTransfer.files));
      }}
    >
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pb-2">
          {attachments.map((a) => (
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
          ))}
          {attaching && (
            <span className="relative inline-flex h-[52px] w-[52px] items-center justify-center overflow-hidden rounded-lg bg-hover text-fg-muted">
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
      {/* 上下文 chip 行（Codex 式）：项目目录（含附加目录计数）/ 执行专家 */}
      <div className="mb-1 flex flex-wrap items-center gap-1.5">
        {mode === "followUp" ? (
          <span
            className="flex h-7 min-w-0 max-w-[240px] items-center gap-1.5 rounded-full bg-hover/70 px-2.5 text-[12px] text-fg-muted"
            title={rootsTitle}
          >
            <Folder size={13} className="shrink-0" />
            <span className="truncate">
              {isolation === "worktree" ? branchName ?? baseName(workspace) : baseName(workspace)}
            </span>
            {extraRootCount > 0 && <span className="shrink-0 text-[11px] text-fg-faint">{rootsBadge}</span>}
          </span>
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
                {/* 执行位置（工作树 / 本地目录）与项目目录同属“任务落在哪里”，收进同一个菜单，工具栏只留权限 */}
                <div className="px-2 pt-1.5 pb-1 text-[11px] text-fg-faint">{t("composer.isolationSection")}</div>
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
                {recentWorkspaces.length > 0 && <div className="px-2 pt-1.5 pb-1 text-[11px] text-fg-faint">{t("composer.recentProjects")}</div>}
                {recentWorkspaces.map((p) => (
                  <MenuItem
                    key={p}
                    icon={<Folder size={13} className="text-fg-faint" />}
                    primary={baseName(p)}
                    sub={p}
                    selected={p === workspace}
                    onClick={() => {
                      onWorkspaceChange(p);
                      close();
                    }}
                  />
                ))}
              </div>
            )}
          </Picker>
        )}
        {!turnBot && (
          <div className="inline-flex items-center gap-0.5">
            <Picker
              variant="chip"
              icon={<Bot size={13} className={expertId ? "text-amber" : undefined} />}
              label={expertLabel}
              title={expertId ? `已绑定专家：${expertLabel}（点击切换）` : "默认通用助手（点击绑定专家；输入 @ 召唤 Bot，输入 / 召唤 Skill）"}
              menuClassName="w-[360px] max-w-[calc(100vw-32px)]"
            >
              {(close) => (
                <>
                  <div className="sticky top-0 z-10 bg-surface px-1 pb-1.5">
                    <input
                      autoFocus
                      value={expertQuery}
                      onChange={(e) => setExpertQuery(e.target.value)}
                      placeholder="搜索专家、领域或技能"
                      className="h-8 w-full rounded-lg bg-subtle px-2.5 text-xs text-fg outline-none focus:bg-hover/60"
                    />
                  </div>
                  <MenuItem
                    primary="默认助手（不调用专家）"
                    sub="标准通用模式，不注入专家库；输入 @ 可召唤 Bot，输入 / 可召唤本机 Skill"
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
                      <div className="px-2 pb-0.5 pt-2 text-[10.5px] font-semibold tracking-wide text-fg-faint">{group.label}</div>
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
                  {expertGroups.length === 0 && <div className="px-2 py-4 text-center text-[11.5px] text-fg-faint">没有匹配的专家</div>}
                </>
              )}
            </Picker>
            {expertId && (
              <button
                type="button"
                className="flex h-6 w-6 items-center justify-center rounded-full text-fg-faint hover:bg-hover hover:text-fg"
                title="退出专家模式，恢复默认助手"
                aria-label="退出专家模式"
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
        className="max-h-[200px] min-h-[42px] w-full resize-none border-0 bg-transparent px-1 py-1 text-[13px] leading-[1.6] text-fg outline-none placeholder:text-fg-faint disabled:opacity-50"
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
      <div className="mt-1.5 flex items-center gap-1">
        <Picker
          icon={sandboxMode === "full-access" ? <ShieldAlert size={13} /> : <ShieldCheck size={13} />}
          label={permissionLabel}
          title={t("composer.permissionTitle")}
          disabled={disabled}
          warning={sandboxMode === "full-access"}
          menuClassName="min-w-[280px]"
        >
          {(close) => (
            <>
              <div className="px-2 pt-1 pb-1.5 text-[11px] text-fg-faint">{t("composer.permissionHint")}</div>
              {permissionOptions.map((option) => (
                <MenuItem
                  key={option.value}
                  icon={option.value === "full-access"
                    ? <ShieldAlert size={13} className="shrink-0 text-amber" />
                    : <ShieldCheck size={13} className="shrink-0 text-fg-faint" />}
                  primary={option.label}
                  sub={option.desc}
                  selected={option.value === sandboxMode}
                  onClick={() => {
                    onSandboxModeChange(option.value);
                    close();
                  }}
                />
              ))}
            </>
          )}
        </Picker>

        <div className="flex-1" />

        {contextTokens !== null && (
          <span
            className="shrink-0 rounded-full px-2 text-[11px] text-fg-faint"
            title="当前任务已消耗的上下文（输入 + 输出 token）"
          >
            上下文 {contextTokens.toLocaleString()} tokens
          </span>
        )}

        <Picker icon={<Sparkles size={13} />} label={modelLabel} alignRight menuClassName="min-w-[272px]" title="选择任务模型">
          {(close) => (
            <>
              <MenuItem
                primary="Auto"
                sub={taskModels !== null && !autoAvailable ? autoUnavailable : undefined}
                disabled={taskModels !== null && !autoAvailable}
                selected={!modelId}
                onClick={() => {
                  onModelChange("");
                  close();
                }}
              />
              {taskModels !== null ? MODEL_GROUPS.map(({ source, label }) => (
                <React.Fragment key={source}>
                  <div className="mt-1.5 px-2 pt-1.5 pb-1 text-[11px] text-fg-faint">{label}</div>
                  {taskModels.filter((model) => model.source === source).map((model) => {
                    const reason = modelUnavailableReason(model, hasImages);
                    const personal = isPersonalModelId(model.logicalModelId);
                    return (
                      <MenuItem
                        key={model.id}
                        icon={<ModelBrandIcon brand={taskModelBrand(model)} size={14} />}
                        primary={taskModelName(model)}
                        // 只保留不可用原因（可操作提示），不再展示描述/入多少出多少的价格文案
                        sub={reason ?? undefined}
                        selected={model.id === modelId}
                        disabled={Boolean(reason)}
                        action={personal ? {
                          icon: <Pencil size={12} />,
                          title: "编辑模型",
                          onClick: () => {
                            setEditingPersonal({ logicalModelId: model.logicalModelId!, taskModel: model });
                            close();
                          }
                        } : undefined}
                        onClick={() => {
                          onModelChange(model.id);
                          close();
                        }}
                      />
                    );
                  })}
                  {!taskModels.some((model) => model.source === source) && <div className="px-2 py-1 text-xs text-fg-faint">暂无模型</div>}
                </React.Fragment>
              )) : models.map((m) => (
                <MenuItem
                  key={m.id}
                  icon={<ModelBrandIcon brand={taskModelBrand({ id: m.id, displayName: m.displayName, actualModelName: m.id, logicalModelId: m.id })} size={14} />}
                  primary={m.displayName}
                  selected={m.id === modelId}
                  onClick={() => {
                    onModelChange(m.id);
                    close();
                  }}
                />
              ))}
              <MenuItem primary="管理模型" icon={<Settings2 size={14} />} onClick={() => {
                close();
                onManageModels();
              }} />
            </>
          )}
        </Picker>

        <input
          ref={imageInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          className="hidden"
          onChange={(e) => {
            pickImages(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <button
          type="button"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-hover disabled:opacity-50"
          title={attachments.length >= 4 ? "最多 4 张图片" : "添加图片（也可粘贴或拖入）"}
          aria-label="添加图片"
          disabled={disabled || attaching || attachments.length >= 4}
          onClick={() => imageInputRef.current?.click()}
        >
          {attaching ? <Loader2 size={13} className="animate-spin" /> : <ImagePlus size={13} />}
        </button>

        <button
          type="button"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-hover disabled:opacity-50"
          title={
            voiceState === "recording" ? t("voice.recording") : voiceState === "transcribing" ? t("voice.transcribing") : t("voice.record")
          }
          disabled={disabled || voiceState === "transcribing"}
          onClick={() => void toggleVoice()}
        >
          {voiceState === "recording" ? (
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red" />
          ) : voiceState === "transcribing" ? (
            <Loader2 size={13} className="animate-spin" />
          ) : (
            <Mic size={13} />
          )}
        </button>

        {control === "stop" ? (
          <button
            type="button"
            className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90"
            onClick={onStop}
            title="停止当前任务"
            aria-label="停止当前任务"
          >
            <Square size={12} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90 disabled:bg-active disabled:text-fg-faint"
            disabled={!canSend}
            onClick={onSubmit}
            title={mode === "followUp" ? "续跑任务" : "派发任务"}
            aria-label={mode === "followUp" ? "续跑任务" : "派发任务"}
          >
            {submitting ? <Loader2 size={15} className="animate-spin" /> : <ArrowUp size={16} />}
          </button>
        )}
      </div>
      {control === "stop" && canSend && (
        <p className="mt-1 px-1 text-[11.5px] text-fg-muted" role="status">{t("general.followUp.queueHint")}</p>
      )}
      {showExtraRootRisk && !disabled && <p className="mt-1 px-1 text-[11.5px] text-amber" role="status">{t("composer.extraRootRisk")}</p>}
      {modelIssue && !disabled && !running && <p className="mt-1 px-1 text-[11.5px] text-fg-muted" role="status">{modelIssue}</p>}
      {voiceError && <p className="mt-1 px-1 text-[11.5px] text-red" role="status">{voiceError}</p>}
      <ProjectPickerDialog
        open={projectDialogOpen}
        mode="select"
        busy={projectSaving}
        onClose={() => {
          if (!projectSaving) setProjectDialogOpen(false);
        }}
        onConfirm={confirmProjectFolder}
      />
      {editingPersonal && (
        <PersonalModelEditorModal
          logicalModelId={editingPersonal.logicalModelId}
          taskModel={editingPersonal.taskModel}
          onClose={() => setEditingPersonal(null)}
        />
      )}
    </div>
  );
}
