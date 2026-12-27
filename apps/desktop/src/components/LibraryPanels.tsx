import React from "react";
import { Brain, Loader2, RefreshCw, X } from "lucide-react";
import type { PluginInfo } from "../lib/workspace-types";
import { PluginsHarnessModal } from "./PluginsHarnessModal";
import { useDialogFocus } from "../lib/dialog-focus";
import { MemoryManager, type MemoryManagerProps } from "./MemoryManager";
import { useI18n } from "../lib/i18n";

export { ModelsModal as ModelsPanel } from "./models/ModelsModal";

interface PanelProps {
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
}

const ICON_BTN = "oc-button oc-button--icon size-7 shrink-0";

function ModalShell({
  title,
  icon,
  onClose,
  onRefresh,
  editing,
  initialFocus,
  children
}: PanelProps & { title: string; icon: React.ReactNode; editing?: boolean; initialFocus?: string; children: React.ReactNode }) {
  const [busy, setBusy] = React.useState(false);
  const dialogRef = useDialogFocus({ onClose, initialFocus });
  return (
    <div className="oc-dialog-backdrop fixed inset-0 flex items-center justify-center z-[100]" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        data-page-navigation="true" data-memory-library
        aria-label={title}
        className="oc-dialog-surface flex max-h-[min(640px,calc(100vh-48px))] w-[560px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 px-5 pt-4 pb-3 text-sm font-semibold text-fg">
          <span className="shrink-0 text-fg-muted">{icon}</span>
          <span className="min-w-0 truncate">{title}</span>
          <div className="flex-1" />
          {!editing && (
            <button
              type="button"
              className={ICON_BTN}
              disabled={busy}
              title="刷新"
              onClick={async () => {
                setBusy(true);
                try {
                  await onRefresh();
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            </button>
          )}
          <button type="button" className={ICON_BTN} onClick={onClose} title="关闭">
            <X size={15} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4.5 pt-3 pb-4.5">{children}</div>
      </div>
    </div>
  );
}

/** 插件面板：DeepSeek Harness 风格插件中心（内置插件拓扑 + 智能识别包名/GitHub URL/本地路径一键安装） */
export function PluginsPanel({
  plugins,
  onClose,
  onRefresh,
  onInstall,
  onUninstall
}: PanelProps & {
  plugins: PluginInfo[];
  onInstall: (source: string) => Promise<unknown>;
  onUninstall: (pluginId: string) => Promise<unknown>;
}) {
  return (
    <PluginsHarnessModal
      plugins={plugins}
      onClose={onClose}
      onRefresh={onRefresh}
      onInstallLegacy={onInstall}
      onUninstallLegacy={onUninstall}
    />
  );
}

/** 快捷入口和设置页共用同一个记忆管理器及数据源。 */
export function MemoryPanel({ onClose, onOpenSettings, ...manager }: MemoryManagerProps & {
  onClose: () => void;
  onOpenSettings: () => void;
}) {
  const { t } = useI18n();
  return (
    <ModalShell
      title={t("personalization.memories")}
      icon={<Brain size={16} />}
      onClose={onClose}
      onRefresh={manager.onRefresh}
      editing
      initialFocus='input[type="search"]'
    >
      <div className="mb-2 flex justify-end">
        <button type="button" onClick={onOpenSettings} className="text-xs text-blue underline-offset-2 hover:underline">
          {t("memory.settingsLink")}
        </button>
      </div>
      <MemoryManager {...manager} />
    </ModalShell>
  );
}
