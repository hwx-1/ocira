import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  DEFAULT_ENGINE_SETTINGS, EngineSettingsSchema, type EngineSettings, type EngineSettingsOverrides
} from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { syncBrowserSettingsSnapshot } from "../lib/browser";
import { getLanguage } from "../lib/i18n";
import { createSettingsWriteQueue } from "../lib/settings-write-queue";

export interface DaemonSettingsState {
  settings: EngineSettings;
  overrides: EngineSettingsOverrides;
  defaults: EngineSettings;
  path: string;
  loading: boolean;
  error: string | null;
  connected: boolean;
  ready?: boolean;
  saving?: boolean;
  replaceSupported?: boolean;
  update: (patch: unknown, options?: { replace?: boolean; resumeTaskId?: string }) => Promise<void>;
  reset: (scope?: string) => Promise<void>;
  refresh: () => Promise<void>;
}

interface MutationResult {
  settings: EngineSettings;
  overrides: EngineSettingsOverrides;
  error?: string | null;
}

interface SettingsGetResult extends MutationResult {
  defaults: EngineSettings;
  path: string;
  replaceSupported?: boolean;
}

const offline = () => new Error(getLanguage() === "zh"
  ? "本机引擎未连接，设置没有保存。请连接后重试。"
  : "The local engine is offline. Changes were not saved. Reconnect and retry.");
const unsupported = () => new Error(getLanguage() === "zh"
  ? "当前引擎不支持安全替换设置。请升级引擎后再导入。"
  : "This engine cannot safely replace settings. Update the engine before importing.");
const messageOf = (err: unknown) => err instanceof Error ? err.message : String(err);
const emitSettings = (settings: EngineSettings) => {
  syncBrowserSettingsSnapshot(settings.browser);
  window.dispatchEvent(new CustomEvent("myagent:settings-changed", { detail: settings }));
};

/** Local preferences are separate. Never overwrite live settings from a stale
 * read, apply an old-engine reply after reconnect, or silently queue offline. */
export function useDaemonSettings(connected: boolean): DaemonSettingsState {
  const [state, setState] = useState<Omit<DaemonSettingsState, "update" | "reset" | "refresh" | "connected">>({
    settings: DEFAULT_ENGINE_SETTINGS, overrides: {}, defaults: DEFAULT_ENGINE_SETTINGS,
    path: "", loading: false, ready: false, saving: false, error: null, replaceSupported: false
  });
  const connection = useRef({ connected, epoch: 0 });
  const operation = useRef({ read: 0, pending: 0, replaceSupported: false });
  const queue = useRef(createSettingsWriteQueue());
  useLayoutEffect(() => {
    connection.current = { connected, epoch: connection.current.epoch + 1 };
    operation.current = { read: 0, pending: 0, replaceSupported: false };
    queue.current.invalidate();
    setState(prev => ({ ...prev, loading: connected, ready: false, saving: false, error: null, replaceSupported: false }));
    return () => {
      connection.current = { connected: false, epoch: connection.current.epoch + 1 };
      queue.current.invalidate();
    };
  }, [connected]);

  const refresh = useCallback(async () => {
    const here = connection.current;
    if (!here.connected || operation.current.pending) return;
    const request = ++operation.current.read;
    const current = () => connection.current.epoch === here.epoch && request === operation.current.read;
    setState(prev => ({ ...prev, loading: true }));
    try {
      const res = await daemonRpc.request<SettingsGetResult>("settings.get", {});
      if (!current()) return;
      // Validate the daemon's effective values without applying a newer client's
      // migration to a still-running older engine.
      const settings = EngineSettingsSchema.parse(res.settings);
      operation.current.replaceSupported = res.replaceSupported === true;
      setState(prev => ({
        ...prev, settings, overrides: res.overrides ?? {}, defaults: EngineSettingsSchema.parse(res.defaults ?? {}),
        path: res.path, loading: false, ready: true, error: res.error ?? null, replaceSupported: res.replaceSupported === true
      }));
      emitSettings(settings);
    } catch (err) {
      if (current()) setState(prev => ({ ...prev, loading: false, error: messageOf(err) }));
    }
  }, []);
  useEffect(() => {
    if (!connected) return;
    const off = daemonRpc.onEvent(event => {
      if (event.type === "permissions.changed") void refresh();
    });
    void refresh();
    return off;
  }, [connected, refresh]);

  const mutate = useCallback(async (method: "settings.update" | "settings.reset", params: Record<string, unknown>) => {
    const here = connection.current;
    if (!here.connected) throw offline();
    const current = () => connection.current.epoch === here.epoch;
    const op = operation.current;
    ++op.read;
    ++op.pending;
    setState(prev => ({ ...prev, loading: false, saving: true }));
    let refreshSupport = false;
    try {
      await queue.current.enqueue(async () => {
        if (!current()) throw offline();
        if (params.replace === true && !op.replaceSupported) throw unsupported();
        const res = await daemonRpc.request<MutationResult>(method, params);
        if (!current()) throw offline();
        const settings = EngineSettingsSchema.parse(res.settings);
        setState(prev => ({ ...prev, settings, overrides: res.overrides ?? {}, error: res.error ?? null }));
        emitSettings(settings);
        refreshSupport = !op.replaceSupported;
      }, offline);
    } catch (err) {
      if (current()) setState(prev => ({ ...prev, error: messageOf(err) }));
      throw err;
    } finally {
      if (current()) {
        --op.pending;
        if (op.pending === 0) {
          setState(prev => ({ ...prev, saving: false }));
          // Finish capability negotiation if a write superseded first load.
          if (refreshSupport) void refresh();
        }
      }
    }
  }, [refresh]);

  const update = useCallback((patch: unknown, options?: { replace?: boolean; resumeTaskId?: string; resumeTaskIds?: string[] }) =>
    mutate("settings.update", { patch, ...(options?.replace && { replace: true }),
      ...(options?.resumeTaskId && { resumeTaskId: options.resumeTaskId }),
      ...(options?.resumeTaskIds && options.resumeTaskIds.length > 0 && { resumeTaskIds: options.resumeTaskIds }) }), [mutate]);
  const reset = useCallback((scope?: string) => mutate("settings.reset", scope ? { scope } : {}), [mutate]);
  return { ...state, connected, update, reset, refresh };
}
