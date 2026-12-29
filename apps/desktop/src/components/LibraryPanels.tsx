import { X } from "lucide-react";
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

/** 插件入口与设置共用目录、权限和安装流程。 */
export function PluginsPanel({
  connected,
  plugins,
  onClose,
  onRefresh,
  onInstall,
  onUninstall
}: PanelProps & {
  connected?: boolean;
  plugins: PluginInfo[];
  onInstall: (source: string) => Promise<unknown>;
  onUninstall: (pluginId: string) => Promise<unknown>;
}) {
  return (
    <PluginsHarnessModal
      connected={connected}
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
  const dialogRef = useDialogFocus({ onClose, initialFocus: "[data-memory-heading]" });
  return (
    <div className="oc-dialog-backdrop fixed inset-0 z-[100]">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t("personalization.memories")}
        data-tauri-drag-region data-page-navigation="true" data-memory-library className="oc-dialog-surface relative overflow-y-auto">
        <button type="button" className="oc-button oc-button--icon oc-library-close" onClick={onClose}
          title={t("common.close")} aria-label={t("common.close")}><X size={16} /></button>
        <MemoryManager {...manager} onOpenSettings={onOpenSettings} />
      </div>
    </div>
  );
}
