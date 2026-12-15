import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, Pencil, X } from "lucide-react";
import type { ModelPoolSnapshot, TaskModelOption, UpdatePersonalModelInput } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import { PERSONAL_PROVIDERS, personalPresetOf, type PersonalProviderProtocol } from "../lib/personal-model";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { modelBrandOf } from "../lib/model-brand";

const INPUT =
  "w-full rounded-lg bg-subtle px-2.5 py-1.5 text-xs text-fg outline-none focus:bg-surface focus:ring-1 focus:ring-line-strong disabled:opacity-50";
const BTN =
  "flex shrink-0 items-center justify-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 text-[12.5px] font-medium text-fg hover:bg-hover disabled:opacity-50";
const PRIMARY_BTN =
  "flex shrink-0 items-center justify-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50";

export interface PersonalModelEditorModalProps {
  /** 要编辑的自建模型（personal-xxx） */
  logicalModelId: string;
  /** 已知的通道信息，用于弹窗打开瞬间回填（随后会用 models.snapshot 校正） */
  taskModel?: TaskModelOption | null;
  onClose: () => void;
  /** 保存成功后回调（workspace 已监听 models.updated 自动刷新，这里用于本地收尾） */
  onSaved?: (input: UpdatePersonalModelInput) => void;
}

interface Draft {
  displayName: string;
  providerType: PersonalProviderProtocol;
  baseUrl: string;
  actualModelName: string;
  apiKey: string;
  vision: boolean;
}

/**
 * 编辑「自己添加的模型」：名称、协议、API 地址、模型 ID、API Key（留空沿用原 Key）、是否支持图片。
 * 保存时后端会重新跑一遍连通性与工具调用探针，通过后才落库。
 */
export function PersonalModelEditorModal({ logicalModelId, taskModel, onClose, onSaved }: PersonalModelEditorModalProps) {
  const { lang } = useI18n();
  const isEn = lang === "en";
  const [draft, setDraft] = useState<Draft>({
    displayName: taskModel?.displayName ?? "",
    providerType: (taskModel?.providerType as PersonalProviderProtocol | undefined) ?? "openai-compatible",
    baseUrl: taskModel?.baseUrl ?? PERSONAL_PROVIDERS["openai-compatible"].url,
    actualModelName: taskModel?.actualModelName ?? "",
    apiKey: "",
    vision: Boolean(taskModel?.capabilities?.includes("vision"))
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"save" | "list" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [remoteModels, setRemoteModels] = useState<string[] | null>(null);

  // 从模型池快照读取当前配置（Key 不回显，apiKey 留空表示不修改）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const snap = await daemonRpc.request<ModelPoolSnapshot>("models.snapshot", {});
        if (cancelled) return;
        const logical = snap.logicalModels?.find((model) => model.id === logicalModelId);
        const endpoint = snap.endpoints?.find((ep) => ep.logicalModelId === logicalModelId);
        setDraft((current) => ({
          displayName: logical?.displayName ?? current.displayName,
          providerType: (endpoint?.providerType as PersonalProviderProtocol | undefined) ?? current.providerType,
          baseUrl: endpoint?.baseUrl ?? current.baseUrl,
          actualModelName: endpoint?.actualModelName ?? current.actualModelName,
          apiKey: "",
          vision: logical?.capabilities?.includes("vision") ?? current.vision
        }));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [logicalModelId]);

  const loadRemoteModels = useCallback(async () => {
    if (busy) return;
    if (!draft.apiKey.trim()) {
      setError(isEn ? "Enter the API Key again before listing models" : "读取型号需要重新填写 API Key");
      return;
    }
    setBusy("list");
    setError(null);
    setRemoteModels(null);
    try {
      const result = await daemonRpc.request<{ ok: boolean; models: string[]; message: string }>("models.fetchRemoteModels", {
        providerType: draft.providerType,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey
      });
      if (!result.ok) throw new Error(result.message);
      setRemoteModels(result.models);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [busy, draft.apiKey, draft.baseUrl, draft.providerType, isEn]);

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy("save");
    setError(null);
    try {
      const input: UpdatePersonalModelInput = {
        logicalModelId,
        displayName: draft.displayName.trim() || draft.actualModelName.trim().slice(0, 128),
        providerType: draft.providerType,
        baseUrl: draft.baseUrl.trim(),
        actualModelName: draft.actualModelName.trim(),
        apiKey: draft.apiKey.trim() || undefined,
        vision: draft.vision
      };
      await daemonRpc.request<ModelPoolSnapshot>("models.updatePersonal", input);
      onSaved?.(input);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const brand = modelBrandOf({
    providerType: draft.providerType,
    baseUrl: draft.baseUrl,
    actualModelName: draft.actualModelName,
    displayName: draft.displayName,
    logicalModelId
  });

  return createPortal(
    <div className="fixed inset-0 z-[400] flex items-center justify-center bg-black/25 p-6" onClick={onClose}>
      <form
        className="w-[520px] max-w-full overflow-hidden rounded-2xl bg-surface text-fg shadow-[0_20px_60px_rgba(0,0,0,0.25)]"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => void save(event)}
      >
        <div className="flex items-center gap-2 px-5 pt-4 pb-3 text-sm font-semibold">
          <span className="shrink-0 text-fg-muted"><Pencil size={15} /></span>
          <ModelBrandIcon brand={brand} size={16} />
          <span className="min-w-0 truncate">
            {isEn ? "Edit model" : "编辑模型"}{draft.displayName ? ` · ${draft.displayName}` : ""}
          </span>
          <div className="flex-1" />
          <button
            type="button"
            title={isEn ? "Close" : "关闭"}
            className="flex h-[26px] w-[26px] items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="px-5 pb-4">
          {error && (
            <p className="m-0 mb-2 rounded-lg bg-red-bg px-3 py-1.5 text-[11.5px] text-red" role="alert">{error}</p>
          )}
          <fieldset className="m-0 grid min-w-0 grid-cols-2 gap-2.5 border-0 p-0" disabled={busy !== null || loading}>
            <label className="grid min-w-0 gap-1 text-xs text-fg-muted">
              {isEn ? "Name (optional)" : "名称（选填）"}
              <input
                className={INPUT}
                maxLength={128}
                value={draft.displayName}
                onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
              />
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-fg-muted">
              {isEn ? "Provider / protocol" : "供应商或协议"}
              <select
                className={INPUT}
                value={personalPresetOf(draft.providerType, draft.baseUrl)}
                onChange={(event) => {
                  const preset = PERSONAL_PROVIDERS[event.target.value as keyof typeof PERSONAL_PROVIDERS];
                  setDraft({ ...draft, providerType: preset.protocol, baseUrl: preset.url });
                  setRemoteModels(null);
                }}
              >
                {Object.entries(PERSONAL_PROVIDERS).map(([id, provider]) => (
                  <option key={id} value={id}>{provider.label}</option>
                ))}
              </select>
            </label>
            <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">
              API 地址
              <input
                className={INPUT}
                required
                type="url"
                value={draft.baseUrl}
                onChange={(event) => {
                  setDraft({ ...draft, baseUrl: event.target.value });
                  setRemoteModels(null);
                }}
              />
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-fg-muted">
              模型 ID
              <input
                className={INPUT}
                required
                maxLength={256}
                value={draft.actualModelName}
                onChange={(event) => setDraft({ ...draft, actualModelName: event.target.value })}
              />
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-fg-muted">
              {isEn ? "API Key (blank = keep current)" : "API Key（留空 = 不修改）"}
              <input
                className={INPUT}
                type="password"
                autoComplete="new-password"
                placeholder={isEn ? "Leave blank to keep the saved Key" : "留空则继续使用已保存的 Key"}
                value={draft.apiKey}
                onChange={(event) => {
                  setDraft({ ...draft, apiKey: event.target.value });
                  setRemoteModels(null);
                }}
              />
            </label>
            <div className="col-span-full flex items-center gap-2">
              <button
                type="button"
                className={BTN}
                disabled={!draft.baseUrl.trim() || !draft.apiKey.trim() || busy !== null}
                onClick={() => void loadRemoteModels()}
              >
                {busy === "list" && <Loader2 size={13} className="animate-spin" />}
                {busy === "list" ? (isEn ? "Loading models" : "正在读取型号") : (isEn ? "List models" : "读取模型列表")}
              </button>
              {remoteModels?.length === 0 && (
                <span role="status" className="text-xs text-fg-muted">
                  {isEn ? "No models for this Key" : "当前 Key 暂无可用型号"}
                </span>
              )}
            </div>
            {remoteModels && remoteModels.length > 0 && (
              <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">
                {isEn ? `Models (${remoteModels.length})` : `可用型号（${remoteModels.length}）`}
                <select
                  className={INPUT}
                  value={remoteModels.includes(draft.actualModelName) ? draft.actualModelName : ""}
                  onChange={(event) => setDraft({ ...draft, actualModelName: event.target.value })}
                >
                  <option value="" disabled>{isEn ? "Pick a model" : "选择完整型号"}</option>
                  {remoteModels.map((id) => <option key={id} value={id}>{id}</option>)}
                </select>
              </label>
            )}
            <label className="col-span-full flex items-center gap-1.5 text-xs text-fg-muted">
              <input
                type="checkbox"
                checked={draft.vision}
                onChange={(event) => setDraft({ ...draft, vision: event.target.checked })}
              />
              {isEn ? "Supports image input" : "支持图片输入"}
            </label>
          </fieldset>

          <div className="mt-3 flex items-center justify-end gap-2">
            <button type="button" className={BTN} disabled={busy !== null} onClick={onClose}>
              {isEn ? "Cancel" : "取消"}
            </button>
            <button type="submit" className={PRIMARY_BTN} disabled={busy !== null || loading}>
              {busy === "save" && <Loader2 size={13} className="animate-spin" />}
              {busy === "save"
                ? (isEn ? "Verifying model" : "正在验证模型")
                : (isEn ? "Test & save" : "测试并保存")}
            </button>
          </div>
        </div>
      </form>
    </div>,
    document.body
  );
}
