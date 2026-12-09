import React, { useEffect, useRef, useState } from "react";
import { ArrowUp, Bot, Folder, GitBranch, ImagePlus, Loader2, Monitor, Settings2, Sparkles, Square, X } from "lucide-react";
import type { ExpertConfig, LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import { MODEL_GROUPS, modelUnavailableReason, taskModelSummary } from "../lib/task-models";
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
  isolation: "local" | "worktree";
  onIsolationChange: (v: "local" | "worktree") => void;
  branchName?: string | null;
  /** followUp 模式下任务是否执行中：执行中显示停止键 */
  running?: boolean;
  onStop?: () => void;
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
    isolation,
    onIsolationChange,
    branchName,
    running,
    onStop,
    attachments = [],
    attaching,
    onAttach,
    onRemoveAttachment
  } = props;

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [pathDraft, setPathDraft] = useState(workspace);
  const [dragOver, setDragOver] = useState(false);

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
    !running &&
    !attaching &&
    !modelIssue &&
    (value.trim().length > 0 || attachments.length > 0) &&
    (mode === "followUp" || workspace.trim().length > 0);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (canSend) onSubmit();
    }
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
    ? selectedModel?.displayName ?? models.find((m) => m.id === modelId)?.displayName ?? modelName ?? "已选模型"
    : "Auto";

  return (
    <div
      className={`composer${dragOver ? " drag-over" : ""}`}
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
        <div className="composer-attachments">
          {attachments.map((a) => (
            <span className="attachment-thumb" key={a.id} title={a.name}>
              <img src={a.dataURL} alt={a.name} />
              <button
                type="button"
                className="attachment-remove"
                title="移除图片"
                onClick={() => onRemoveAttachment?.(a.id)}
              >
                <X size={10} />
              </button>
            </span>
          ))}
          {attaching && (
            <span className="attachment-thumb uploading">
              <Loader2 size={14} className="spin" />
            </span>
          )}
        </div>
      )}
      <textarea
        ref={textareaRef}
        rows={1}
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
        style={{ display: "none" }}
        onChange={(e) => {
          pickImages(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      <div className="composer-bar">
        <button
          type="button"
          className="picker-btn"
          title="添加图片（粘贴 / 拖拽截图亦可）"
          disabled={disabled || attaching}
          onClick={() => fileInputRef.current?.click()}
        >
          {attaching ? <Loader2 size={13} className="spin" /> : <ImagePlus size={13} />}
        </button>
        {mode === "followUp" ? (
          <span className="picker-btn" style={{ cursor: "default" }} title={workspace}>
            {isolation === "worktree" ? <GitBranch size={13} /> : <Monitor size={13} />}
            <span className="picker-label">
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
              <div style={{ padding: 4 }}>
                <div className="dropdown-label" style={{ padding: "2px 4px 5px" }}>
                  本机项目目录（绝对路径）
                </div>
                <input
                  className="dropdown-input"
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
                {recentWorkspaces.length > 0 && <div className="dropdown-label">最近项目</div>}
                {recentWorkspaces.map((p) => (
                  <MenuItem
                    key={p}
                    icon={<Folder size={13} color="#8f8f8f" />}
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
                  icon={<GitBranch size={13} color="#8f8f8f" />}
                  primary="工作树隔离（推荐）"
                  sub="独立 Git worktree + 分支，多任务并行互不干扰，完成后一键应用"
                  selected={isolation === "worktree"}
                  onClick={() => {
                    onIsolationChange("worktree");
                    close();
                  }}
                />
                <MenuItem
                  icon={<Monitor size={13} color="#8f8f8f" />}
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

        <div className="spacer" />

        <Picker icon={<Sparkles size={13} />} label={modelLabel} alignRight menuClassName="task-model-menu" title="选择任务模型">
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
                  <div className="model-menu-heading">{label}</div>
                  {taskModels.filter((model) => model.source === source).map((model) => {
                    const reason = modelUnavailableReason(model, hasImages);
                    return (
                      <MenuItem
                        key={model.id}
                        primary={model.displayName}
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
                  {!taskModels.some((model) => model.source === source) && <div className="model-menu-empty">暂无模型</div>}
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
          <button type="button" className="send-btn" onClick={onStop} title="停止当前任务">
            <Square size={12} fill="currentColor" />
          </button>
        ) : (
          <button
            type="button"
            className="send-btn"
            disabled={!canSend}
            onClick={onSubmit}
            title={mode === "followUp" ? "续跑任务（Enter）" : "派发任务（Enter）"}
          >
            {submitting ? <Loader2 size={15} className="spin" /> : <ArrowUp size={16} />}
          </button>
        )}
      </div>
      {modelIssue && !disabled && !running && <p className="composer-model-note" role="status">{modelIssue}</p>}
    </div>
  );
}
