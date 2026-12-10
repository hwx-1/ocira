import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, Bot, Folder, GitBranch, ImagePlus, Loader2, Mic, Monitor, Settings2, Sparkles, Square, X } from "lucide-react";
import type { ExpertConfig, LogicalModel, TaskModelOption, UsageStats } from "@myagent/protocol-sdk";
import { MODEL_GROUPS, modelUnavailableReason, taskModelName, taskModelSummary } from "../lib/task-models";
import { usePrefs } from "../hooks/usePrefs";
import { daemonRpc } from "../lib/daemon-rpc";
import { t } from "../lib/i18n";
import { getVoiceState, startRecording, stopRecording, subscribeVoice, type VoiceState } from "../lib/voice";
import { baseName } from "../lib/workspace-types";
import { MenuItem, Picker } from "./Picker";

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
  recentWorkspaces: string[];
  experts: ExpertConfig[];
  expertId: string;
  onExpertChange: (v: string) => void;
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
    recentWorkspaces,
    experts,
    expertId,
    onExpertChange,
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
    branchName,
    running,
    onStop,
    queueWhileRunning,
    attachments = [],
    attaching,
    onAttach,
    onRemoveAttachment
  } = props;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { prefs } = usePrefs();
  const sendShortcut = prefs.sendShortcut;
  const [pathDraft, setPathDraft] = useState(workspace);
  const [dragOver, setDragOver] = useState(false);
  const [contextTokens, setContextTokens] = useState<number | null>(null);
  const [voiceState, setVoiceState] = useState<VoiceState>(getVoiceState());
  const [voiceError, setVoiceError] = useState<string | null>(null);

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
    setPathDraft(workspace);
  }, [workspace]);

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
  const selectedModel = taskModels?.find((model) => model.id === modelId);
  const autoAvailable = taskModels?.some((model) =>
    model.source === "official" && model.priceTier !== "premium" && !modelUnavailableReason(model, hasImages));
  const autoUnavailable = hasImages ? "暂无支持图片的官方模型，请手动选择" : "暂无可用官方模型，请手动选择或添加模型";
  const modelIssue = taskModels === null ? undefined
    : !modelId ? (autoAvailable ? undefined : autoUnavailable)
    : selectedModel ? modelUnavailableReason(selectedModel, hasImages) : "所选模型已不可用，请重新选择";

  const canSend =
    !disabled &&
    !submitting &&
    !attaching &&
    !modelIssue &&
    (!running || (mode === "followUp" && Boolean(queueWhileRunning))) &&
    (value.trim().length > 0 || attachments.length > 0) &&
    (mode === "followUp" || workspace.trim().length > 0);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;
    // 发送快捷键（设置页「一般」）：enter = Enter 发送；modEnter = Enter 换行、⌘/Ctrl+Enter 发送
    const shouldSend = sendShortcut === "enter" ? !e.shiftKey : mod;
    if (!shouldSend) return;
    e.preventDefault();
    if (canSend) onSubmit();
  };

  const pickImages = (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (images.length > 0) onAttach?.(images);
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.some((f) => f.type.startsWith("image/"))) {
      e.preventDefault();
      pickImages(files);
    }
  };

  const expertLabel = expertId ? experts.find((x) => x.id === expertId)?.name ?? expertId : "自动匹配专家";
  const modelLabel = modelId
    ? (selectedModel ? taskModelName(selectedModel) : models.find((m) => m.id === modelId)?.displayName ?? modelName ?? "已选模型")
    : "Auto";

  return (
    <div
      className={`mx-auto w-full max-w-[760px] rounded-[20px] border bg-surface px-3 pt-2.5 pb-2 focus-within:border-fg-faint ${
        dragOver ? "border-accent shadow-[0_0_0_3px_rgba(0,0,0,0.06)]" : "border-line-strong shadow-[0_2px_10px_rgba(0,0,0,0.04)]"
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
              className="relative inline-flex h-[52px] w-[52px] items-center justify-center overflow-hidden rounded-lg border border-line-strong bg-hover"
              key={a.id}
              title={a.name}
            >
              <img src={a.dataURL} alt={a.name} className="h-full w-full object-cover" />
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
            <span className="relative inline-flex h-[52px] w-[52px] items-center justify-center overflow-hidden rounded-lg border border-line-strong bg-hover text-fg-muted">
              <Loader2 size={14} className="animate-spin" />
            </span>
          )}
        </div>
      )}
      <textarea
        ref={textareaRef}
        rows={1}
        className="max-h-[200px] w-full resize-none border-0 bg-transparent px-1 py-0.5 text-[13px] leading-[1.6] text-fg outline-none placeholder:text-fg-faint disabled:opacity-50"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
      />
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        className="hidden"
        onChange={(e) => {
          pickImages(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <button
          type="button"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-hover disabled:opacity-50"
          title="添加图片（粘贴 / 拖拽截图亦可）"
          disabled={disabled || attaching}
          onClick={() => fileInputRef.current?.click()}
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
        {mode === "followUp" ? (
          <span className="flex h-7 min-w-0 max-w-[220px] items-center gap-1.5 rounded-full px-2 text-xs text-fg-faint" title={workspace}>
            {isolation === "worktree" ? <GitBranch size={13} /> : <Monitor size={13} />}
            <span className="truncate">
              {isolation === "worktree" ? branchName ?? baseName(workspace) : baseName(workspace)}
            </span>
          </span>
        ) : (
          <Picker
            icon={<Monitor size={13} />}
            label={workspace.trim() ? baseName(workspace) : "选择项目目录"}
            title={workspace || "输入本机项目绝对路径"}
          >
            {(close) => (
              <div className="p-1">
                <div className="px-2 pt-1 pb-1.5 text-[11px] text-fg-faint">
                  本机项目目录（绝对路径）
                </div>
                <input
                  className="mb-1 w-full rounded-lg border border-line-strong bg-surface px-2 py-1.5 text-xs text-fg outline-none focus:border-amber-border"
                  value={pathDraft}
                  autoFocus
                  placeholder="/path/to/project"
                  onChange={(e) => setPathDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && pathDraft.trim()) {
                      onWorkspaceChange(pathDraft.trim());
                      close();
                    }
                  }}
                />
                {recentWorkspaces.length > 0 && <div className="px-2 pt-1.5 pb-1 text-[11px] text-fg-faint">最近项目</div>}
                {recentWorkspaces.map((p) => (
                  <MenuItem
                    key={p}
                    icon={<Folder size={13} className="text-fg-faint" />}
                    primary={baseName(p)}
                    sub={p}
                    selected={p === workspace}
                    onClick={() => {
                      onWorkspaceChange(p);
                      setPathDraft(p);
                      close();
                    }}
                  />
                ))}
              </div>
            )}
          </Picker>
        )}

        {mode === "new" && (
          <Picker
            icon={<GitBranch size={13} />}
            label={isolation === "worktree" ? "工作树隔离" : "本地目录"}
            title="任务执行隔离模式"
          >
            {(close) => (
              <>
                <MenuItem
                  icon={<GitBranch size={13} className="text-fg-faint" />}
                  primary="工作树隔离（推荐）"
                  sub="独立 Git worktree + 分支，多任务并行互不干扰，完成后一键应用"
                  selected={isolation === "worktree"}
                  onClick={() => {
                    onIsolationChange("worktree");
                    close();
                  }}
                />
                <MenuItem
                  icon={<Monitor size={13} className="text-fg-faint" />}
                  primary="本地目录"
                  sub="直接在项目目录执行，变更立即生效（非 Git 项目必选）"
                  selected={isolation === "local"}
                  onClick={() => {
                    onIsolationChange("local");
                    close();
                  }}
                />
              </>
            )}
          </Picker>
        )}

        <Picker icon={<Bot size={13} />} label={expertLabel} title="选择执行专家">
          {(close) => (
            <>
              <MenuItem
                primary="自动匹配专家"
                sub="由主控按任务语义路由"
                selected={!expertId}
                onClick={() => {
                  onExpertChange("");
                  close();
                }}
              />
              {experts.map((ex) => (
                <MenuItem
                  key={ex.id}
                  primary={ex.name}
                  sub={ex.description}
                  selected={ex.id === expertId}
                  onClick={() => {
                    onExpertChange(ex.id);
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
                sub={taskModels === null ? "由执行引擎自动选择"
                  : !autoAvailable ? autoUnavailable : "优先使用合适的低成本官方模型"}
                disabled={taskModels !== null && !autoAvailable}
                selected={!modelId}
                onClick={() => {
                  onModelChange("");
                  close();
                }}
              />
              {taskModels !== null ? MODEL_GROUPS.map(({ source, label }) => (
                <React.Fragment key={source}>
                  <div className="mt-1 border-t border-line px-2 pt-2 pb-1 text-[11px] text-fg-muted">{label}</div>
                  {taskModels.filter((model) => model.source === source).map((model) => {
                    const reason = modelUnavailableReason(model, hasImages);
                    return (
                      <MenuItem
                        key={model.id}
                        primary={taskModelName(model)}
                        sub={reason ?? taskModelSummary(model)}
                        selected={model.id === modelId}
                        disabled={Boolean(reason)}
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
                  primary={m.displayName}
                  sub={m.capabilities.join(" · ")}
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

        {mode === "followUp" && running ? (
          <button
            type="button"
            className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90"
            onClick={onStop}
            title="停止当前任务"
          >
            <Square size={12} fill="currentColor" />
          </button>
        ) : null}
        {mode === "followUp" && running && !queueWhileRunning ? null : (
          <button
            type="button"
            className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full bg-accent text-accent-contrast hover:opacity-90 disabled:bg-active disabled:text-fg-faint"
            disabled={!canSend}
            onClick={onSubmit}
            title={
              mode === "followUp"
                ? running
                  ? "排队追加：本轮结束后自动续跑（Enter）"
                  : "续跑任务（Enter）"
                : "派发任务（Enter）"
            }
          >
            {submitting ? <Loader2 size={15} className="animate-spin" /> : <ArrowUp size={16} />}
          </button>
        )}
      </div>
      {modelIssue && !disabled && !running && <p className="mt-1 px-1 text-[11.5px] text-fg-muted" role="status">{modelIssue}</p>}
      {voiceError && <p className="mt-1 px-1 text-[11.5px] text-red" role="status">{voiceError}</p>}
    </div>
  );
}
