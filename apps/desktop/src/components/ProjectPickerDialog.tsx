import React, { useEffect, useRef, useState } from "react";
import { Folder, FolderOpen, Loader2, X } from "lucide-react";
import { canPickFolder, pickFolder, pickFolders } from "../lib/folder-picker";
import { t } from "../lib/i18n";
import { useDialogFocus } from "../lib/dialog-focus";
import { baseName } from "../lib/workspace-types";

export interface ProjectPickerDialogProps {
  open: boolean;
  /** 弹窗用途：register = 注册到侧栏；select = 为当前任务选择项目目录 */
  mode?: "register" | "select";
  busy?: boolean;
  onClose: () => void;
  onConfirm: (input: { path: string; name: string; additional?: string[] }) => void | Promise<void>;
}

/**
 * 「创建本地项目」弹窗（与 TRAE 的添加本地项目一致）：
 * 先填名称、再选择文件夹；名称默认跟随文件夹名，选择后仍可修改。
 * 浏览器预览没有原生选择器，可直接粘贴绝对路径。
 */
export function ProjectPickerDialog({
  open,
  mode = "register",
  busy = false,
  onClose,
  onConfirm
}: ProjectPickerDialogProps) {
  const [path, setPath] = useState("");
  const [additional, setAdditional] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [picking, setPicking] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const pathRef = useRef<HTMLInputElement>(null);
  const dialogRef = useDialogFocus({
    enabled: open,
    onClose: () => { if (!busy && !picking) onClose(); },
    initialFocus: canPickFolder ? "#project-dialog-name" : "[data-project-path]"
  });

  useEffect(() => {
    if (!open) return;
    setPath("");
    setAdditional([]);
    setName("");
    setNameTouched(false);
    setPicking(false);
    setLocalError(null);
  }, [open]);

  if (!open) return null;

  const trimmedPath = path.trim();
  const trimmedName = name.trim() || (trimmedPath ? baseName(trimmedPath) : "");
  const confirmDisabled = !trimmedPath || !trimmedName || busy || picking;
  const shownError = localError;

  /** 路径变化时同步项目名；用户手动改过名称后不再覆盖 */
  const updatePath = (next: string) => {
    setPath(next);
    setLocalError(null);
    if (!nameTouched || !name.trim()) {
      setName(next.trim() ? baseName(next.trim()) : "");
    }
  };

  const chooseFolder = async () => {
    if (!canPickFolder) {
      pathRef.current?.focus();
      return;
    }
    setLocalError(null);
    setPicking(true);
    try {
      if (mode === "select") {
        const [first, ...rest] = await pickFolders(t("projectDialog.multiTitle")) ?? [];
        if (!first) return;
        updatePath(first);
        setAdditional(rest);
      } else {
        const picked = await pickFolder(t("projectDialog.pickerTitle"));
        if (picked) updatePath(picked);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  };

  const submit = async () => {
    if (confirmDisabled) return;
    setLocalError(null);
    try {
      await onConfirm({ path: trimmedPath, name: trimmedName, ...(additional.length && { additional }) });
    } catch (err) {
      // 父组件也可通过 error 展示引擎错误；这里兜底捕获，避免未处理的 Promise rejection
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div
      className="oc-dialog-backdrop fixed inset-0 z-[90] flex items-center justify-center p-5"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy && !picking) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-dialog-title"
        className="oc-dialog-surface flex max-h-[90vh] w-[560px] max-w-full select-text flex-col overflow-hidden"
      >
        <div className="flex items-start justify-between px-6 pt-5 pb-1">
          <h2 id="project-dialog-title" className="m-0 text-[17px] font-semibold tracking-[-0.01em] text-fg">
            {mode === "select" ? t("projectDialog.selectTitle") : t("projectDialog.title")}
          </h2>
          <button
            type="button"
            className="-mr-1.5 -mt-1 flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50"
            title={t("common.close")}
            aria-label={t("common.close")}
            disabled={busy || picking}
            onClick={onClose}
          >
            <X size={17} />
          </button>
        </div>

        <div className="overflow-y-auto px-6 pt-4 pb-5">
          <label className="mb-1.5 block text-[13px] font-semibold text-fg" htmlFor="project-dialog-name">
            {t("projectDialog.name")}
          </label>
          <div className="oc-field flex h-10 items-center gap-2.5 px-3">
            <Folder size={16} className="shrink-0 text-fg-muted" />
            <input
              id="project-dialog-name"
              className="oc-field-inner min-w-0 flex-1 text-[13px]"
              value={name}
              maxLength={80}
              placeholder={t("projectDialog.namePlaceholder")}
              onChange={(event) => {
                setNameTouched(true);
                setName(event.target.value);
                setLocalError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && trimmedPath) {
                  event.preventDefault();
                  void submit();
                }
              }}
            />
          </div>

          <div className="mt-5 mb-1.5 text-[13px] font-semibold text-fg">{t("projectDialog.folder")}</div>
          <div className="flex flex-col rounded-xl bg-subtle/45 p-3">
            {trimmedPath ? (
              <div className="flex flex-1 flex-col justify-center">
                <div className="flex items-start gap-3 rounded-lg px-2 py-2.5">
                  <FolderOpen size={22} className="mt-0.5 shrink-0 text-fg-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13.5px] font-medium text-fg" title={trimmedPath}>
                      {baseName(trimmedPath) || trimmedPath}
                    </div>
                    <div className="mt-1 break-all font-code text-[11.5px] leading-[1.6] text-fg-faint">{trimmedPath}</div>
                  </div>
                  <button
                    type="button"
                    className="oc-button oc-button--subtle oc-button--compact shrink-0 px-2.5 py-1 text-xs"
                    disabled={busy || picking}
                    onClick={() => void chooseFolder()}
                  >
                    {t("projectDialog.change")}
                  </button>
                </div>
                {additional.length > 0 && (
                  <ul className="m-0 max-h-32 overflow-auto px-2 text-xs text-fg-muted">
                    {additional.map(folder => <li className="break-all py-1" key={folder}>{folder}</li>)}
                  </ul>
                )}
                {!canPickFolder && (
                  <input
                    ref={pathRef}
                  data-project-path
                  aria-label={t("projectDialog.folder")}
                    className="mt-3 oc-field h-9 w-full px-3 font-code text-xs"
                    value={path}
                    placeholder="/Users/you/project"
                    onChange={(event) => updatePath(event.target.value)}
                  />
                )}
              </div>
            ) : (
              <button
                type="button"
                className="group flex min-h-[130px] flex-1 cursor-pointer flex-col items-center justify-center rounded-lg py-3 text-center transition-colors hover:bg-hover disabled:cursor-wait"
                disabled={busy || picking}
                onClick={() => void chooseFolder()}
              >
                <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-subtle text-fg-muted transition-colors group-hover:bg-active group-hover:text-fg">
                  {picking ? <Loader2 size={21} className="animate-spin" /> : <Folder size={21} />}
                </span>
                <span className="mt-3 text-[14px] font-semibold text-fg">
                  {picking ? t("projectDialog.picking") : t("projectDialog.addFolder")}
                </span>
                <span className="mt-1.5 text-[12.5px] text-fg-faint">{t(mode === "select" && canPickFolder ? "projectDialog.multiTitle" : "projectDialog.folderHint")}</span>
                <span className="mt-4 inline-flex h-8 items-center rounded-[8px] bg-active px-3.5 text-[12.5px] font-medium text-fg group-hover:bg-line">
                  {t("projectDialog.choose")}
                </span>
              </button>
            )}
            {!canPickFolder && !trimmedPath && (
              <input
                ref={pathRef}
                data-project-path
                aria-label={t("projectDialog.folder")}
                className="mt-4 oc-field h-9 w-full px-3 font-code text-xs"
                value={path}
                placeholder={t("projectDialog.pathPlaceholder")}
                onChange={(event) => updatePath(event.target.value)}
              />
            )}
          </div>

          {shownError && (
            <div role="alert" className="mt-3 rounded-lg border border-red/25 bg-red-bg px-3 py-2 text-[12px] leading-[1.6] text-red">
              {shownError}
            </div>
          )}
          {mode === "select" && (
            <p className="mt-3 mb-0 text-[11.5px] leading-[1.6] text-fg-faint">{t("projectDialog.selectNote")}</p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-6 pt-1 pb-5">
          <button
            type="button"
            className="h-9 rounded-[9px] bg-active px-4 text-[13px] font-medium text-fg hover:bg-line disabled:opacity-50"
            disabled={busy || picking}
            onClick={onClose}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="flex h-9 min-w-[92px] items-center justify-center gap-1.5 rounded-[9px] bg-accent px-4 text-[13px] font-medium text-accent-contrast hover:opacity-90 disabled:cursor-not-allowed disabled:bg-active disabled:text-fg-faint"
            disabled={confirmDisabled}
            onClick={() => void submit()}
          >
            {busy && <Loader2 size={13} className="animate-spin" />}
            {mode === "select" ? t("projectDialog.useFolder") : t("projectDialog.create")}
          </button>
        </div>
      </div>
    </div>
  );
}
