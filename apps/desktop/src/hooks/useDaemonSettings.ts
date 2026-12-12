import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_ENGINE_SETTINGS,
  resolveEngineSettings,
  type EngineSettings,
  type EngineSettingsOverrides
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { syncBrowserSettingsSnapshot } from "../lib/browser";

export interface DaemonSettingsState {
  settings: EngineSettings;
  overrides: EngineSettingsOverrides;
  defaults: EngineSettings;
  path: string;
  loading: boolean;
  error: string | null;
  /** 引擎未连接时为 false：此时只能看默认值，改动会在连上后重试 */
  connected: boolean;
  update: (patch: unknown) => Promise<void>;
  reset: (scope?: string) => Promise<void>;
  refresh: () => Promise<void>;
}

interface SettingsGetResult {
  settings: EngineSettings;
  overrides: EngineSettingsOverrides;
  defaults: EngineSettings;
  path: string;
  error: string | null;
}

/** 引擎设置（设置页落到引擎侧的项）：读取 / 深合并更新 / 按分组重置 */
export function useDaemonSettings(connected: boolean): DaemonSettingsState {
  const [state, setState] = useState<Omit<DaemonSettingsState, "update" | "reset" | "refresh">>({
    settings: DEFAULT_ENGINE_SETTINGS,
    overrides: {},
    defaults: DEFAULT_ENGINE_SETTINGS,
    path: "",
    loading: connected,
    error: null,
    connected
  });

  const refresh = useCallback(async () => {
    if (!connected) {
      setState((prev) => ({ ...prev, loading: false, connected: false }));
      return;
    }
    setState((prev) => ({ ...prev, loading: true }));
    try {
      const res = await daemonRpc.request<SettingsGetResult>("settings.get", {});
      const settings = resolveEngineSettings(res.settings);
      syncBrowserSettingsSnapshot(settings.browser);
      setState({
        settings,
        overrides: res.overrides,
        defaults: resolveEngineSettings(res.defaults),
        path: res.path,
        loading: false,
        error: res.error,
        connected: true
      });
    } catch (err) {
      setState((prev) => ({ ...prev, loading: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }, [connected]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const update = useCallback(
    async (patch: unknown) => {
      try {
        const res = await daemonRpc.request<{ settings: EngineSettings; overrides: EngineSettingsOverrides }>(
          "settings.update",
          { patch }
        );
        const settings = resolveEngineSettings(res.settings);
        syncBrowserSettingsSnapshot(settings.browser);
        setState((prev) => ({ ...prev, settings, overrides: res.overrides, error: null }));
        window.dispatchEvent(new CustomEvent("myagent:settings-changed", { detail: settings }));
      } catch (err) {
        setState((prev) => ({ ...prev, error: err instanceof Error ? err.message : String(err) }));
        throw err;
      }
    },
    []
  );

  const reset = useCallback(async (scope?: string) => {
    const res = await daemonRpc.request<{ settings: EngineSettings; overrides: EngineSettingsOverrides }>(
      "settings.reset",
      scope ? { scope } : {}
    );
    const settings = resolveEngineSettings(res.settings);
    syncBrowserSettingsSnapshot(settings.browser);
    setState((prev) => ({ ...prev, settings, overrides: res.overrides, error: null }));
    window.dispatchEvent(new CustomEvent("myagent:settings-changed", { detail: settings }));
  }, []);

  return { ...state, update, reset, refresh };
}
