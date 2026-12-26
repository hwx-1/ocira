import React, { useMemo, useState } from "react";
import { ArrowLeft, Check, Loader2, Search } from "lucide-react";
import type {
  AddPersonalModelInput,
  CreateEndpointInput,
  TaskModelOption,
  UpdatePersonalModelInput
} from "@myagent/protocol-sdk";
import { useI18n } from "../../lib/i18n";
import { taskModelName } from "../../lib/task-models";
import { ProviderBrandIcon } from "../ModelIcon";
import { Button, INPUT_CLASS, Note } from "../settings/primitives";
import {
  QUICK_PROVIDER_PRESETS,
  suggestPresetForModel,
  type ModelCatalogItem,
  type PresetOption
} from "./model-pool-view";

export type ModelFormState =
  | { mode: "add"; prefill?: { modelId?: string; displayName?: string; appLabel?: string } }
  | { mode: "edit"; model: TaskModelOption }
  | { mode: "activate"; item: ModelCatalogItem };

export interface ModelFormPaneProps {
  form: ModelFormState;
  connected: boolean;
  onCancel: () => void;
  onLoadRemoteModels: (input: Pick<AddPersonalModelInput, "providerType" | "baseUrl" | "apiKey">) => Promise<string[]>;
  onAddPersonal: (input: AddPersonalModelInput) => Promise<void>;
  onUpdatePersonal: (input: UpdatePersonalModelInput) => Promise<void>;
  onAddEndpoint: (input: CreateEndpointInput) => Promise<void>;
  onSuccess: (message: string) => void;
}

const PROTOCOLS = [
  { id: "openai-compatible" as const, label: "OpenAI Compatible" },
  { id: "anthropic" as const, label: "Anthropic" },
  { id: "google" as const, label: "Google Gemini" }
];

function initialPresetFor(form: ModelFormState): PresetOption | undefined {
  if (form.mode === "activate") {
    return suggestPresetForModel(form.item.logicalModelId, form.item.name);
  }
  if (form.mode === "add" && form.prefill) {
    return suggestPresetForModel(form.prefill.appLabel, form.prefill.modelId);
  }
  if (form.mode === "edit" && form.model.personal) {
    const cleanUrl = form.model.personal.baseUrl.replace(/\/+$/, "");
    return QUICK_PROVIDER_PRESETS.find(
      (p) => p.providerType === form.model.personal?.providerType && p.baseUrl.replace(/\/+$/, "") === cleanUrl
    );
  }
  return undefined;
}

export function ModelFormPane({
  form,
  connected,
  onCancel,
  onLoadRemoteModels,
  onAddPersonal,
  onUpdatePersonal,
  onAddEndpoint,
  onSuccess
}: ModelFormPaneProps) {
  const { t } = useI18n();
  const original = form.mode === "edit" ? form.model : null;
  const activating = form.mode === "activate" ? form.item : null;
  const initPreset = useMemo(() => initialPresetFor(form), [form]);

  const [selectedPresetId, setSelectedPresetId] = useState<string>(initPreset?.id ?? "custom");
  const [draft, setDraft] = useState<{
    providerType: "openai-compatible" | "anthropic" | "google";
    baseUrl: string;
    displayName: string;
    actualModelName: string;
    apiKey: string;
    vision: boolean;
  }>(() => ({
    providerType: original?.personal?.providerType ?? initPreset?.providerType ?? "openai-compatible",
    baseUrl: original?.personal?.baseUrl ?? initPreset?.baseUrl ?? "https://api.openai.com/v1",
    displayName:
      original?.displayName ??
      (form.mode === "add" ? form.prefill?.displayName ?? "" : activating?.name ?? ""),
    actualModelName:
      original?.actualModelName ??
      (form.mode === "add"
        ? form.prefill?.modelId ?? ""
        : initPreset?.suggestedModels[0] ?? activating?.modelId ?? ""),
    apiKey: "",
    vision: original?.capabilities.includes("vision") ?? activating?.capabilities.includes("vision") ?? false
  }));
  const [windowText, setWindowText] = useState<string>(() => original?.personal?.contextWindow?.toString() ?? "");
  const [remoteModels, setRemoteModels] = useState<string[] | null>(null);
  const [remoteFilter, setRemoteFilter] = useState("");
  const [busy, setBusy] = useState<"list" | "submit" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activePreset = useMemo(
    () => QUICK_PROVIDER_PRESETS.find((p) => p.id === selectedPresetId),
    [selectedPresetId]
  );

  const needsKey =
    !original ||
    draft.providerType !== original.personal?.providerType ||
    draft.baseUrl.trim().replace(/\/+$/, "") !== original.personal?.baseUrl;

  const applyPreset = (preset?: PresetOption) => {
    setError(null);
    setRemoteModels(null);
    setRemoteFilter("");
    setWindowText("");
    if (!preset) {
      setSelectedPresetId("custom");
      setDraft((prev) => ({
        ...prev,
        providerType: "openai-compatible",
        apiKey: original ? "" : prev.apiKey
      }));
      return;
    }
    setSelectedPresetId(preset.id);
    setDraft((prev) => ({
      ...prev,
      providerType: preset.providerType,
      baseUrl: preset.baseUrl,
      actualModelName:
        form.mode === "activate"
          ? preset.suggestedModels[0] ?? prev.actualModelName
          : prev.actualModelName || preset.suggestedModels[0] || "",
      apiKey: original ? "" : prev.apiKey
    }));
  };

  const filteredRemote = useMemo(() => {
    if (!remoteModels) return [];
    const q = remoteFilter.trim().toLowerCase();
    if (!q) return remoteModels;
    return remoteModels.filter((id) => id.toLowerCase().includes(q));
  }, [remoteModels, remoteFilter]);

  const fetchModels = async () => {
    if (busy || !connected) return;
    setBusy("list");
    setError(null);
    setRemoteModels(null);
    setRemoteFilter("");
    try {
      const list = await onLoadRemoteModels({
        providerType: draft.providerType,
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey
      });
      setRemoteModels(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !connected) return;
    setBusy("submit");
    setError(null);
    try {
      const actualModelName = draft.actualModelName.trim();
      const apiKey = draft.apiKey.trim();
      const baseUrl = draft.baseUrl.trim();
      if (!actualModelName) throw new Error(t("models.form.errModelId"));
      if (needsKey && !apiKey) throw new Error(t("models.form.errApiKey"));

      if (activating && activating.logicalModelId) {
        await onAddEndpoint({
          logicalModelId: activating.logicalModelId,
          providerType: draft.providerType,
          baseUrl,
          actualModelName,
          apiKey
        });
        onSuccess(t("models.form.activated", { name: activating.name }));
        return;
      }

      const displayName = draft.displayName.trim() || actualModelName.slice(0, 128);
      const contextWindow = windowText.trim() ? Number(windowText) : undefined;
      if (
        contextWindow !== undefined &&
        (!Number.isSafeInteger(contextWindow) || contextWindow < 1024 || contextWindow > 10_000_000)
      ) {
        throw new Error(t("models.form.errWindow"));
      }

      if (original) {
        await onUpdatePersonal({
          endpointId: original.id,
          providerType: draft.providerType,
          baseUrl,
          actualModelName,
          displayName,
          vision: draft.vision,
          contextWindow: contextWindow ?? null,
          apiKey: apiKey || undefined
        });
        onSuccess(
          t("models.form.saved", {
            name: displayName,
            mode: draft.vision ? t("models.form.modeVision") : t("models.form.modeText")
          })
        );
      } else {
        await onAddPersonal({
          providerType: draft.providerType,
          baseUrl,
          actualModelName,
          displayName,
          apiKey,
          vision: draft.vision,
          contextWindow
        });
        onSuccess(t("models.form.added", { name: displayName }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const title = original
    ? t("models.form.editTitle", { name: taskModelName(original) })
    : activating
      ? t("models.form.activateTitle", { name: activating.name })
      : t("models.form.addTitle");

  const submitLabel =
    busy === "submit"
      ? t("models.form.verifying")
      : original
        ? t("models.form.submitEdit")
        : activating
          ? t("models.form.submitActivate")
          : t("models.form.submitAdd");

  return (
    <form aria-label={title} onSubmit={(e) => void handleSubmit(e)} className="grid min-w-0 gap-4">
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="oc-button oc-button--icon oc-button--compact"
          disabled={busy !== null}
          onClick={onCancel}
          title={t("common.cancel")}
          aria-label={t("common.cancel")}
        >
          <ArrowLeft size={14} />
        </button>
        <h3 className="m-0 text-[16px] font-semibold tracking-[-0.01em] text-fg">{title}</h3>
      </div>

      {activating && activating.logicalModelId && (
        <Note>{t("models.form.activateNote", { id: activating.logicalModelId })}</Note>
      )}

      {/* 常用厂商快捷预设（添加 / 激活模式） */}
      {!original && (
        <div className="space-y-2">
          <div className="text-xs font-medium text-fg-muted">{t("models.form.presets")}</div>
          <div className="flex flex-wrap gap-1.5">
            {QUICK_PROVIDER_PRESETS.map((preset) => {
              const active = selectedPresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  disabled={busy !== null}
                  aria-pressed={active}
                  onClick={() => applyPreset(preset)}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] transition-colors ${
                    active
                      ? "border-accent bg-active font-medium text-fg"
                      : "border-transparent bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
                  }`}
                >
                  <ProviderBrandIcon id={preset.iconId} size={13} />
                  <span>{preset.label.replace(/（.*）/, "")}</span>
                </button>
              );
            })}
            <button
              type="button"
              disabled={busy !== null}
              aria-pressed={selectedPresetId === "custom"}
              onClick={() => applyPreset(undefined)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] transition-colors ${
                selectedPresetId === "custom"
                  ? "border-accent bg-active font-medium text-fg"
                  : "border-transparent bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
              }`}
            >
              <span>{t("models.form.customPreset")}</span>
            </button>
          </div>
        </div>
      )}

      <fieldset className="m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0 sm:grid-cols-2" disabled={busy !== null || !connected}>
        {!activating && (
          <label className="grid min-w-0 gap-1 text-xs text-fg-muted">
            {t("models.form.displayName")}
            <input
              data-model-form-name
              className={INPUT_CLASS}
              maxLength={128}
              placeholder={t("models.form.displayNamePlaceholder")}
              value={draft.displayName}
              onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
            />
          </label>
        )}

        <label className={`grid min-w-0 gap-1 text-xs text-fg-muted ${activating ? "col-span-full" : ""}`}>
          {t("models.form.protocol")}
          <select
            className={INPUT_CLASS}
            value={draft.providerType}
            onChange={(e) => {
              const nextType = e.target.value as "openai-compatible" | "anthropic" | "google";
              setSelectedPresetId("custom");
              setWindowText("");
              setRemoteModels(null);
              setDraft((prev) => ({
                ...prev,
                providerType: nextType,
                apiKey: original ? "" : prev.apiKey
              }));
            }}
          >
            {PROTOCOLS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>

        <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">
          {t("models.form.baseUrl")}
          <input
            className={INPUT_CLASS}
            required
            type="url"
            value={draft.baseUrl}
            onChange={(e) => {
              setSelectedPresetId("custom");
              setWindowText("");
              setRemoteModels(null);
              setDraft((prev) => ({
                ...prev,
                baseUrl: e.target.value,
                apiKey: original ? "" : prev.apiKey
              }));
            }}
          />
        </label>

        <label className="grid min-w-0 gap-1 text-xs text-fg-muted">
          {t("models.form.modelId")}
          <input
            className={INPUT_CLASS}
            required
            maxLength={256}
            placeholder={t("models.form.modelIdPlaceholder")}
            value={draft.actualModelName}
            onChange={(e) => {
              setWindowText("");
              setDraft({ ...draft, actualModelName: e.target.value });
            }}
          />
        </label>

        <label className="grid min-w-0 gap-1 text-xs text-fg-muted">
          {t("models.form.apiKey")}
          <input
            className={INPUT_CLASS}
            required={needsKey}
            type="password"
            autoComplete="new-password"
            placeholder={needsKey ? t("models.form.apiKeyPlaceholder") : t("models.form.apiKeyKeep")}
            value={draft.apiKey}
            onChange={(e) => {
              setDraft({ ...draft, apiKey: e.target.value });
              setRemoteModels(null);
            }}
          />
        </label>

        {activePreset?.keyHint && (
          <div className="col-span-full -mt-1.5 text-[11px] text-fg-faint">{activePreset.keyHint}</div>
        )}

        {activePreset && activePreset.suggestedModels.length > 0 && (
          <div className="col-span-full flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-fg-faint">{t("models.form.suggested")}:</span>
            {activePreset.suggestedModels.map((modelId) => (
              <button
                key={modelId}
                type="button"
                onClick={() => {
                  setWindowText("");
                  setDraft((prev) => ({ ...prev, actualModelName: modelId }));
                }}
                className={`rounded-md px-2 py-0.5 font-code text-[11px] transition-colors ${
                  draft.actualModelName === modelId
                    ? "bg-active font-medium text-fg"
                    : "bg-subtle text-fg-muted hover:bg-hover hover:text-fg"
                }`}
              >
                {modelId}
              </button>
            ))}
          </div>
        )}

        {original && needsKey && (
          <span className="col-span-full text-xs text-amber" role="status">
            {t("models.form.keyChangedWarn")}
          </span>
        )}

        {/* 拉取远程模型列表 + 可搜索列表 */}
        <div className="col-span-full flex flex-wrap items-center gap-2">
          <Button
            disabled={!draft.baseUrl.trim() || !draft.apiKey.trim() || busy !== null}
            busy={busy === "list"}
            onClick={() => void fetchModels()}
          >
            {busy === "list" ? t("models.form.fetchingModels") : t("models.form.fetchModels")}
          </Button>
          {original && !draft.apiKey && !needsKey && (
            <span className="text-[11px] text-fg-faint">{t("models.form.fetchNeedKey")}</span>
          )}
          {remoteModels?.length === 0 && (
            <span role="status" className="text-xs text-fg-muted">
              {t("models.form.fetchEmpty")}
            </span>
          )}
        </div>

        {remoteModels && remoteModels.length > 0 && (
          <div className="col-span-full space-y-1.5 rounded-xl bg-subtle/50 p-2.5">
            <label className="oc-field flex items-center gap-2 px-2.5 py-1.5 text-xs text-fg-muted">
              <Search size={12.5} aria-hidden className="shrink-0" />
              <input
                type="search"
                className="oc-field-inner w-full min-w-0 text-xs text-fg"
                placeholder={t("models.form.remoteSearch", { count: remoteModels.length })}
                value={remoteFilter}
                onChange={(e) => setRemoteFilter(e.target.value)}
              />
            </label>
            <div className="max-h-40 space-y-0.5 overflow-y-auto" role="listbox" aria-label={t("models.form.modelId")}>
              {filteredRemote.map((id) => {
                const picked = draft.actualModelName === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="option"
                    aria-selected={picked}
                    onClick={() => {
                      setWindowText("");
                      setDraft((prev) => ({ ...prev, actualModelName: id }));
                    }}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left font-code text-[11.5px] transition-colors ${
                      picked ? "bg-active font-medium text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                    }`}
                  >
                    <span className="truncate">{id}</span>
                    {picked && <Check size={12} className="shrink-0 text-green" />}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {!activating && (
          <>
            <label className="col-span-full grid min-w-0 gap-1 text-xs text-fg-muted">
              {t("models.form.contextWindow")}
              <input
                className={INPUT_CLASS}
                type="number"
                inputMode="numeric"
                min={1024}
                max={10_000_000}
                step={1}
                placeholder={t("models.form.contextWindowPlaceholder")}
                value={windowText}
                onChange={(e) => setWindowText(e.target.value)}
              />
              <span className="text-[11px] leading-relaxed text-fg-faint">{t("models.form.contextWindowHint")}</span>
            </label>

            <label className="col-span-full flex cursor-pointer items-center gap-3 rounded-xl bg-subtle/50 px-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block text-[12.5px] font-medium text-fg">{t("models.form.vision")}</span>
                <span className="mt-0.5 block text-[11.5px] leading-relaxed text-fg-muted">
                  {t("models.form.visionHint")}
                </span>
              </span>
              <input
                type="checkbox"
                aria-label={t("models.form.vision")}
                className="h-4 w-4 shrink-0 accent-accent"
                checked={draft.vision}
                onChange={(e) => setDraft({ ...draft, vision: e.target.checked })}
              />
            </label>
          </>
        )}
      </fieldset>

      {error && (
        <div role="alert" className="rounded-xl bg-red-bg px-3 py-2 text-xs text-red">
          {error}
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        <Button disabled={busy !== null} onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={busy !== null || !connected}>
          {busy === "submit" && <Loader2 size={13} className="animate-spin" />}
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}
