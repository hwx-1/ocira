import React from "react";
import { Check } from "lucide-react";
import { EXPERT_CAPABILITIES, EXPERT_CAPABILITY_META, EXPERT_DOMAINS, type ExpertCapability, type ExpertDomain, type ExpertInvocationMode } from "@myagent/protocol-sdk";
import type { ExpertDraft, ExpertSaveIssue } from "../lib/expert-editor";
import { useI18n } from "../lib/i18n";
import { Segmented, TextArea, TextInput } from "./settings/primitives";

export function ExpertEditor({ draft, isNew, disabled, section, issue, onChange }: {
  section?: "basic" | "permissions";
  issue?: ExpertSaveIssue | null;
  draft: ExpertDraft; isNew: boolean; disabled: boolean; onChange: (next: ExpertDraft) => void;
}) {
  const { t } = useI18n();
  const set = <K extends keyof ExpertDraft>(key: K, value: ExpertDraft[K]) => onChange({ ...draft, [key]: value });
  const labelClass = "grid min-w-0 gap-1.5 text-[13px] font-medium text-fg";
  const heading = "m-0 text-[13px] font-semibold text-fg";

  return <fieldset disabled={disabled} className="m-0 grid min-w-0 gap-5 border-0 p-0">
    {section !== "permissions" && <>
    <div className="grid gap-4">
      <div className="grid grid-cols-1 gap-4 min-[630px]:grid-cols-2">
        <label className={labelClass}>{t("expertLibrary.name")}
          <TextInput data-expert-editor-name aria-invalid={issue === "name"} value={draft.name} maxLength={80} placeholder={t("expertLibrary.namePlaceholder")}
            onChange={event => set("name", event.target.value)} />
        </label>
        {isNew ? <label className={labelClass}>{t("expertLibrary.id")}
          <TextInput aria-invalid={issue === "id" || issue === "idDuplicate"} value={draft.id} maxLength={80} className="font-code" placeholder="expert-my-specialist"
            onChange={event => set("id", event.target.value)} />
        </label> : <div className="grid min-w-0 gap-1.5 text-[13px]">
          <span className="font-medium text-fg">{t("expertLibrary.id")}</span>
          <code className="min-w-0 truncate py-1.5 text-fg-muted" title={draft.id}>{draft.id}</code>
        </div>}
      </div>
      <label className={labelClass}>{t("expertLibrary.description")}
        <TextInput aria-invalid={issue === "description"} value={draft.description} maxLength={1000} placeholder={t("expertLibrary.descriptionPlaceholder")}
          onChange={event => set("description", event.target.value)} />
      </label>
      <div className="grid grid-cols-1 gap-4 min-[630px]:grid-cols-2">
        <label className={labelClass}>{t("expertLibrary.domain")}
          <select className="oc-field px-2.5 py-1.5 text-xs" value={draft.domain}
            onChange={event => set("domain", event.target.value as ExpertDomain)}>
            {EXPERT_DOMAINS.map(domain => <option key={domain} value={domain}>{t(`expertLibrary.domain.${domain}`)}</option>)}
          </select>
        </label>
        <label className={labelClass}>{t("expertLibrary.skills")}
          <TextInput aria-invalid={issue === "skills"} value={draft.skillsText} onChange={event => set("skillsText", event.target.value)} placeholder="React, Git, UX" />
        </label>
      </div>
    </div>

    <div className="grid gap-4">
      <label className={labelClass}>{t("expertLibrary.prompt")}
        <TextArea aria-invalid={issue === "prompt"} value={draft.systemPrompt} rows={6} maxLength={50000} className="min-h-[118px] leading-relaxed"
          placeholder={t("expertLibrary.promptPlaceholder")} onChange={event => set("systemPrompt", event.target.value)} />
      </label>
      <label className={labelClass}>{t("expertLibrary.verification")}
        <TextArea aria-invalid={issue === "verification"} value={draft.verificationText} rows={3} className="min-h-[64px] leading-relaxed"
          placeholder={t("expertLibrary.verificationPlaceholder")} onChange={event => set("verificationText", event.target.value)} />
      </label>
    </div>

    </>}
    {section !== "basic" && <>
    <div className="grid gap-2">
      <h4 className={heading}>{t("expertLibrary.invocation")}</h4>
      <div role="group" aria-label={t("expertLibrary.invocation")}>
        <Segmented<ExpertInvocationMode> value={draft.invocationMode} onChange={value => set("invocationMode", value)}
          options={[["manual", t("expertLibrary.manual")], ["auto", t("expertLibrary.auto")]]} />
      </div>
      <p className="m-0 text-xs leading-relaxed text-fg-muted">{t(draft.invocationMode === "auto" ? "expertLibrary.autoHelp" : "expertLibrary.manualHelp")}</p>
    </div>

    <div className="grid gap-2">
      <h4 className={heading}>{t("expertLibrary.capabilities")}</h4>
      <div role="group" aria-label={t("expertLibrary.capabilities")} className="grid grid-cols-2 gap-2 min-[900px]:grid-cols-3">
        {EXPERT_CAPABILITIES.map(cap => {
          const checked = draft.capabilities.includes(cap);
          const shadowed = cap !== "all" && draft.capabilities.includes("all");
          const toggle = (capability: ExpertCapability) => {
            if (capability === "all") set("capabilities", checked ? draft.capabilities.filter(value => value !== "all") : [...draft.capabilities, "all"]);
            else set("capabilities", checked ? draft.capabilities.filter(value => value !== capability) : [...draft.capabilities, capability]);
          };
          return <button type="button" key={cap} aria-pressed={checked}
            title={EXPERT_CAPABILITY_META[cap].description} disabled={shadowed}
            className="oc-button justify-start! aria-pressed:bg-active"
            onClick={() => toggle(cap)}>
            {checked && <Check size={11} aria-hidden />}{t(`expertLibrary.capability.${cap}`)}
          </button>;
        })}
      </div>
      <p className="m-0 text-xs leading-relaxed text-fg-muted">{t("expertLibrary.permissions")}</p>
      {draft.capabilities.includes("all") && <p className="m-0 text-xs leading-relaxed text-amber">{t("expertLibrary.allToolsCaution")}</p>}
    </div>

    <div className="grid gap-2">
      <h4 className={heading}>{t("expertLibrary.model")}</h4>
      <div className="grid grid-cols-1 gap-4 min-[670px]:grid-cols-3">
        <label className={labelClass}>{t("expertLibrary.tier")}
          <select className="oc-field px-2.5 py-1.5 text-xs" value={draft.tier}
            onChange={event => set("tier", event.target.value as ExpertDraft["tier"])}>
            {(["fast", "coding", "reasoning", "vision", "tool_use", "structured_output"] as const).map(tier =>
              <option key={tier} value={tier}>{t(`expertLibrary.tier.${tier}`)}</option>)}
          </select>
        </label>
        <label className={labelClass}>{t("expertLibrary.temperature")}
          <TextInput inputMode="decimal" aria-invalid={issue === "temperature"} value={draft.temperature}
            onChange={event => set("temperature", event.target.value)} />
        </label>
        <label className={labelClass}>{t("expertLibrary.modelId")}
          <TextInput value={draft.preferredModelId} className="font-code"
            placeholder={t("expertLibrary.defaultModel")} onChange={event => set("preferredModelId", event.target.value)} />
        </label>
      </div>
    </div>
    </>}
  </fieldset>;
}
