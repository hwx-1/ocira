import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import type { MemoryEntry } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { Button, Card, DangerConfirm, Note, Row, SectionHeader, Segmented, Switch, TextArea } from "../primitives";

/** 个性化：全局指令 / 输出详细度 / 记忆自动生成 + 本机记忆管理（删除） */
export function PersonalizationSection() {
  useI18n();
  const { daemon, connected, prefs, updatePrefs } = useSettings();
  const personalization = daemon.settings.personalization;
  const [draft, setDraft] = useState(personalization.customInstructions);
  const [memories, setMemories] = useState<MemoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setDraft(personalization.customInstructions), [personalization.customInstructions]);

  const loadMemories = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setError(null);
    try {
      setMemories(await daemonRpc.request<MemoryEntry[]>("memory.list", {}));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories]);

  const removeMemory = async (id: string) => {
    try {
      await daemonRpc.request("memory.delete", { id });
      setMemories((prev) => prev.filter((m) => m.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const clearMemories = async () => {
    try {
      for (const memory of memories) await daemonRpc.request("memory.delete", { id: memory.id });
      setMemories([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      void loadMemories();
    }
  };

  const dirty = draft !== personalization.customInstructions;

  return (
    <div>
      <SectionHeader title={t("personalization.title")} desc={t("personalization.desc")} />

      <Card>
        <Row label={t("personalization.tone")} desc={t("personalization.toneDesc")}>
          <Segmented
            value={personalization.tone}
            disabled={!connected}
            options={[
              ["pragmatic", t("personalization.tone.pragmatic")],
              ["friendly", t("personalization.tone.friendly")],
              ["concise", t("personalization.tone.concise")]
            ]}
            onChange={(tone) => void daemon.update({ personalization: { tone } })}
          />
        </Row>
        <Row label={t("personalization.instructions")} desc={t("personalization.instructionsDesc")} stacked>
          <TextArea
            rows={5}
            value={draft}
            disabled={!connected}
            placeholder={t("personalization.instructionsPlaceholder")}
            onChange={(e) => setDraft(e.target.value)}
          />
          <div className="mt-2 flex justify-end">
            <Button
              variant="primary"
              disabled={!connected || !dirty}
              onClick={() => void daemon.update({ personalization: { customInstructions: draft } })}
            >
              {t("common.save")}
            </Button>
          </div>
        </Row>
        <Row label={t("personalization.verbosity")}>
          <Segmented
            value={personalization.outputVerbosity}
            disabled={!connected}
            options={[
              ["concise", t("personalization.verbosity.concise")],
              ["default", t("personalization.verbosity.default")],
              ["detailed", t("personalization.verbosity.detailed")]
            ]}
            onChange={(outputVerbosity) => void daemon.update({ personalization: { outputVerbosity } })}
          />
        </Row>
      </Card>

      <Card title={t("personalization.memories")}>
        <Row label={t("personalization.memoryEnabled")} desc={t("personalization.memoryEnabledDesc")}>
          <Switch
            label={t("personalization.memoryEnabled")}
            checked={personalization.memoryEnabled}
            disabled={!connected}
            onChange={(memoryEnabled) => void daemon.update({ personalization: { memoryEnabled } }).catch(() => undefined)}
          />
        </Row>
        <Row label={t("personalization.memoryAuto")} desc={t("personalization.memoryAutoDesc")}>
          <Switch
            label={t("personalization.memoryAuto")}
            checked={personalization.memoryAutoGenerate}
            disabled={!connected || !personalization.memoryEnabled}
            onChange={(memoryAutoGenerate) => void daemon.update({ personalization: { memoryAutoGenerate } })}
          />
        </Row>
        <Row
          label={t("personalization.memories")}
          desc={t("personalization.memoriesDesc", { count: memories.length })}
          stacked
        >
          <div className="flex flex-col gap-1.5">
            {memories.length === 0 && (
              <div className="text-xs text-fg-faint">{loading ? t("common.loading") : t("common.empty")}</div>
            )}
            {memories.map((memory) => (
              <div
                key={memory.id}
                className="flex items-start gap-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-xs"
              >
                <span className="shrink-0 rounded bg-active px-1.5 py-0.5 text-[11px] text-fg-muted">
                  {t(`personalization.scope.${memory.scope}`)}
                </span>
                <span className="min-w-0 flex-1 break-words text-fg">{memory.content}</span>
                <button
                  type="button"
                  className="shrink-0 rounded p-1 text-fg-muted hover:bg-hover hover:text-red"
                  title={t("common.delete")}
                  onClick={() => void removeMemory(memory.id)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center justify-end gap-2">
            <Button onClick={() => void loadMemories()} disabled={!connected} busy={loading}>
              <RefreshCw size={13} />
              {t("common.refresh")}
            </Button>
            <DangerConfirm
              label={t("personalization.clearMemories")}
              confirmLabel={t("personalization.clearMemoriesConfirm")}
              disabled={!connected || memories.length === 0}
              onConfirm={() => void clearMemories()}
            />
          </div>
        </Row>
        {error && <Note tone="err">{error}</Note>}
      </Card>
      <Card>
        <Row label={t("personalization.suggestedPrompts")} desc={t("personalization.suggestedPromptsDesc")}>
          <Switch
            label={t("personalization.suggestedPrompts")}
            checked={prefs.showSuggestedPrompts}
            onChange={(showSuggestedPrompts) => updatePrefs({ showSuggestedPrompts })}
          />
        </Row>
      </Card>
    </div>
  );
}
