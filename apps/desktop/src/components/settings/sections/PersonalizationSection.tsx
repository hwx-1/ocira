import { ChevronRight } from "lucide-react";
import React, { useState } from "react";
import { MemoryManager } from "../../MemoryManager";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { useSettingsDraft } from "../use-settings-draft";
import { Button, Card, Note, Row, SectionDescription, Segmented, Switch, TextArea } from "../primitives";

/** 个性化：全局指令、输出详细度与本机记忆管理。 */
export function PersonalizationSection() {
  useI18n();
  const { daemon, connected, prefs, updatePrefs, memoryManager } = useSettings();
  const personalization = daemon.settings.personalization;
  const { draft, setDraft, dirty, restore } = useSettingsDraft(personalization.customInstructions);
  const [memorySettingSaving, setMemorySettingSaving] = useState(false);
  const [settingError, setSettingError] = useState<string | null>(null);


  const updateMemorySetting = async (patch: Partial<typeof personalization>) => {
    if (memorySettingSaving) return;
    setMemorySettingSaving(true);
    setSettingError(null);
    try {
      await daemon.update({ personalization: patch });
    } catch (err) {
      setSettingError(err instanceof Error ? err.message : String(err));
    } finally {
      setMemorySettingSaving(false);
    }
  };

  const disabled = !connected || daemon.ready === false || daemon.loading || memorySettingSaving;

  return (
    <div>
      <SectionDescription desc={t("personalization.desc")} />

      <Card title={t("personalization.preferences")}>
        <Row label={t("personalization.tone")}>
          <Segmented
            value={personalization.tone}
            disabled={disabled}
            options={[
              ["pragmatic", t("personalization.tone.pragmatic")],
              ["friendly", t("personalization.tone.friendly")],
              ["concise", t("personalization.tone.concise")]
            ]}
            onChange={(tone) => void updateMemorySetting({ tone })}
          />
        </Row>
        <Row label={t("personalization.verbosity")}>
          <Segmented
            value={personalization.outputVerbosity}
            disabled={disabled}
            options={[
              ["concise", t("personalization.verbosity.concise")],
              ["default", t("personalization.verbosity.default")],
              ["detailed", t("personalization.verbosity.detailed")]
            ]}
            onChange={(outputVerbosity) => void updateMemorySetting({ outputVerbosity })}
          />
        </Row>
        <Row label={t("personalization.suggestedPrompts")} desc={t("personalization.suggestedPromptsDesc")}>
          <Switch
            label={t("personalization.suggestedPrompts")}
            checked={prefs.showSuggestedPrompts}
            onChange={(showSuggestedPrompts) => updatePrefs({ showSuggestedPrompts })}
          />
        </Row>
      </Card>

      <Card title={t("personalization.instructions")} plain>
        <TextArea aria-label={t("personalization.instructions")}
          rows={4}
          value={draft}
          disabled={disabled}
          placeholder={t("personalization.instructionsPlaceholder")}
          onChange={(e) => setDraft(e.target.value)}
        />
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-xs text-fg-muted">{t("personalization.instructionsDesc")}</span>
          {dirty && <Button onClick={restore} disabled={memorySettingSaving}>{t("common.cancel")}</Button>}
          <Button
            variant="primary"
            disabled={disabled || !dirty}
            busy={memorySettingSaving}
            onClick={() => void updateMemorySetting({ customInstructions: draft })}
          >
            {t("common.save")}
          </Button>
        </div>
      </Card>
      <Card title={t("personalization.memories")}>
        <Row label={t("personalization.memoryEnabled")} desc={t("personalization.memoryEnabledDesc")}>
          <Switch
            label={t("personalization.memoryEnabled")}
            checked={personalization.memoryEnabled}
            disabled={!connected || daemon.loading || memorySettingSaving}
            onChange={(memoryEnabled) => void updateMemorySetting({ memoryEnabled })}
          />
        </Row>
        <Row label={t("personalization.memoryAuto")} desc={t("personalization.memoryAutoDesc")}>
          <Switch
            label={t("personalization.memoryAuto")}
            checked={personalization.memoryAutoGenerate}
            disabled={!connected || daemon.loading || memorySettingSaving || !personalization.memoryEnabled}
            onChange={(memoryAutoGenerate) => void updateMemorySetting({ memoryAutoGenerate })}
          />
        </Row>
        {memoryManager?.policy?.semantic && <Row label={t("personalization.memorySemantic")}
          desc={t(memoryManager.policy.semantic === "unavailable"
            ? "personalization.memorySemanticUnavailable" : memoryManager.policy.semantic === "building"
              ? "personalization.memorySemanticBuilding" : "personalization.memorySemanticDesc")}>
          <Switch
            label={t("personalization.memorySemantic")}
            checked={personalization.memorySemanticSearch}
            disabled={!connected || daemon.loading || memorySettingSaving || !personalization.memoryEnabled}
            onChange={(memorySemanticSearch) => void updateMemorySetting({ memorySemanticSearch })}
          />
        </Row>}
        {settingError && <p className="m-0 text-xs text-red" role="alert">{settingError}</p>}
        <details className="settings-fold mt-2">
          <summary><ChevronRight size={14} />{t("memory.howCapture")}</summary>
          <Note>{t("memory.captureExample")}</Note>
          <Note>{t("memory.captureGlobal")}</Note>
          <Note>{t("memory.capturePrivacy")}</Note>
        </details>
        {memoryManager && <details className="settings-fold">
          <summary><ChevronRight size={14} />{t("memory.manage")}</summary>
          <div className="pt-2"><MemoryManager {...memoryManager} allowClear /></div>
        </details>}
      </Card>
    </div>
  );
}
