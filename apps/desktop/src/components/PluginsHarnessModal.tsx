import React from "react";
import { useDialogFocus } from "../lib/dialog-focus";
import { useI18n } from "../lib/i18n";
import type { PluginInfo } from "../lib/workspace-types";
import { PluginLibrary } from "./settings/sections/PluginCenter";
export type { PluginInstallCandidate } from "./settings/sections/PluginResolve";

export interface PluginsHarnessModalProps {
  plugins: PluginInfo[];
  connected?: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void> | void;
  onInstallLegacy: (source: string) => Promise<unknown>;
  onUninstallLegacy: (pluginId: string) => Promise<unknown>;
}

export function PluginsHarnessModal({ onClose, connected = true, ...legacy }: PluginsHarnessModalProps) {
  const { lang } = useI18n();
  const dialogRef = useDialogFocus({ onClose, initialFocus: "[data-plugin-search]" });
  return <div className="oc-dialog-backdrop fixed inset-0 z-[100] flex items-center justify-center" onClick={onClose}>
    <div ref={dialogRef} role="dialog" aria-modal="true" data-tauri-drag-region data-page-navigation="true" data-plugins-library
      aria-label={lang === "en" ? "Plugins" : "插件"} className="oc-dialog-surface oc-extension-window"
      onClick={event => event.stopPropagation()}>
      <PluginLibrary connected={connected} onClose={onClose} legacy={legacy} />
    </div>
  </div>;
}
