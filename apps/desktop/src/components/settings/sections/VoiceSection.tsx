import React, { useCallback, useEffect, useState } from "react";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import type { EndpointStatusView } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import {
  checkMicrophonePermission,
  getHotkeyStatus,
  subscribeHotkeyStatus,
  testMicrophone,
  type CheckState
} from "../../../lib/selfcheck";
import { formatKeys } from "../../../lib/shortcuts";
import { useSettings } from "../context";
import { Button, Card, KeyRecorder, Note, Row, SectionHeader, Segmented, Select, TextInput } from "../primitives";

function timeOf(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface SelfCheckResult {
  voice: CheckState & { channel: string };
  vision: CheckState;
}

/** 语音：热键 / 触发方式 / 识别通道 / 词典 / 最近录音 + 运行时自检 */
export function VoiceSection() {
  useI18n();
  const { daemon, prefs, updatePrefs, connected } = useSettings();
  const voice = daemon.settings.voice;
  const [recording, setRecording] = useState(false);
  const [endpoints, setEndpoints] = useState<EndpointStatusView[]>([]);
  const [draft, setDraft] = useState("");
  const [whisper, setWhisper] = useState(voice.whisperPath);
  const [language, setLanguage] = useState(voice.language);
  const [mic, setMic] = useState<CheckState | null>(null);
  const [hotkey, setHotkey] = useState<CheckState>(() => getHotkeyStatus());
  const [engineCheck, setEngineCheck] = useState<SelfCheckResult | null>(null);

  useEffect(() => setWhisper(voice.whisperPath), [voice.whisperPath]);
  useEffect(() => setLanguage(voice.language), [voice.language]);
  useEffect(() => subscribeHotkeyStatus(() => setHotkey(getHotkeyStatus())), []);

  const runSelfCheck = useCallback(async () => {
    setMic(await checkMicrophonePermission());
    if (!connected) return;
    try {
      setEngineCheck(await daemonRpc.request<SelfCheckResult>("system.selfcheck", {}));
    } catch (err) {
      setEngineCheck({
        voice: { ok: false, channel: "none", detail: err instanceof Error ? err.message : String(err) },
        vision: { ok: false, detail: "" }
      });
    }
  }, [connected]);

  useEffect(() => {
    void runSelfCheck();
  }, [runSelfCheck]);

  const loadEndpoints = useCallback(async () => {
    if (!connected) return;
    try {
      const snap = await daemonRpc.request<{ endpoints: EndpointStatusView[] }>("models.snapshot", {});
      setEndpoints((snap.endpoints ?? []).filter((ep) => ep.providerType === "openai-compatible"));
    } catch {
      /* 端点列表读取失败不影响其他设置 */
    }
  }, [connected]);

  useEffect(() => {
    void loadEndpoints();
  }, [loadEndpoints]);

  const addWord = () => {
    const value = draft.trim();
    if (!value || prefs.voiceDictionary.includes(value)) return;
    updatePrefs({ voiceDictionary: [...prefs.voiceDictionary, value] });
    setDraft("");
  };

  return (
    <div>
      <SectionHeader title={t("voice.title")} desc={t("voice.desc")} />

      <Card
        title={t("voice.selfcheck")}
        right={
          <Button onClick={() => void runSelfCheck()} disabled={!connected}>
            <RefreshCw size={13} />
            {t("voice.selfcheckRun")}
          </Button>
        }
      >
        <Row label={t("voice.selfcheckMic")} desc={mic?.detail}>
          <span className={`text-xs ${mic?.ok ? "text-green" : "text-red"}`}>{mic ? (mic.ok ? "OK" : "✕") : "…"}</span>
          <Button onClick={() => void testMicrophone().then(setMic)}>{t("voice.selfcheckMicTest")}</Button>
        </Row>
        <Row label={t("voice.selfcheckHotkey")} desc={hotkey.detail}>
          <span className={`text-xs ${hotkey.ok ? "text-green" : "text-red"}`}>{hotkey.ok ? "OK" : "✕"}</span>
        </Row>
        <Row label={t("voice.selfcheckChannel")} desc={engineCheck?.voice.detail}>
          <span className={`text-xs ${engineCheck?.voice.ok ? "text-green" : "text-red"}`}>
            {engineCheck ? (engineCheck.voice.ok ? "OK" : "✕") : "…"}
          </span>
        </Row>
        <Note>{t("voice.selfcheckDesc")}</Note>
      </Card>

      <Card title={t("voice.hotkey")}>
        <Row label={t("voice.hotkey")} desc={t("voice.hotkeyDesc")}>
          {recording ? (
            <KeyRecorder
              onCapture={(keys) => {
                setRecording(false);
                updatePrefs({ voiceHotkey: keys });
              }}
              onCancel={() => setRecording(false)}
            />
          ) : (
            <>
              <span className="font-code text-xs text-fg">{formatKeys(prefs.voiceHotkey)}</span>
              <Button onClick={() => setRecording(true)}>{t("voice.rebind")}</Button>
            </>
          )}
        </Row>
        <Row label={t("voice.mode")} desc={t("voice.modeDesc")}>
          <Segmented
            value={prefs.voiceMode}
            options={[
              ["hold", t("voice.mode.hold")],
              ["toggle", t("voice.mode.toggle")]
            ]}
            onChange={(voiceMode) => updatePrefs({ voiceMode })}
          />
        </Row>
        <Note>{t("voice.globalNote")}</Note>
      </Card>

      <Card
        title={t("voice.channel")}
        right={
          <Button onClick={() => void loadEndpoints()} disabled={!connected}>
            <RefreshCw size={13} />
            {t("common.refresh")}
          </Button>
        }
      >
        <Row label={t("voice.whisperPath")} desc={t("voice.whisperPathDesc")}>
          <TextInput
            className="w-[260px]"
            value={whisper}
            disabled={!connected}
            placeholder="/opt/homebrew/bin/whisper"
            onChange={(e) => setWhisper(e.target.value)}
            onBlur={() => {
              if (whisper.trim() !== voice.whisperPath) void daemon.update({ voice: { whisperPath: whisper.trim() } });
            }}
          />
        </Row>
        <Row label={t("voice.endpoint")} desc={t("voice.endpointDesc")}>
          <Select
            className="w-[260px]"
            value={voice.endpointId}
            disabled={!connected || Boolean(voice.whisperPath.trim())}
            options={[["", t("voice.endpointAuto")], ...endpoints.map((ep) => [ep.endpointId, ep.logicalModelId] as [string, string])]}
            onChange={(endpointId) => void daemon.update({ voice: { endpointId } })}
          />
        </Row>
        <Row label={t("voice.language")} desc={t("voice.languageDesc")}>
          <TextInput
            className="w-[120px]"
            value={language}
            disabled={!connected}
            placeholder="zh"
            onChange={(e) => setLanguage(e.target.value)}
            onBlur={() => {
              if (language.trim() !== voice.language) void daemon.update({ voice: { language: language.trim() } });
            }}
          />
        </Row>
      </Card>

      <Card title={t("voice.dictionary")}>
        <Row label={t("voice.dictionary")} desc={t("voice.dictionaryDesc")} stacked>
          <div className="flex flex-col gap-1.5">
            {prefs.voiceDictionary.length === 0 && <div className="text-xs text-fg-faint">{t("voice.dictionaryEmpty")}</div>}
            {prefs.voiceDictionary.map((entry) => (
              <div key={entry} className="flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs">
                <span className="min-w-0 flex-1 truncate font-code text-[11.5px] text-fg">{entry}</span>
                <button
                  type="button"
                  className="shrink-0 rounded p-1 text-fg-muted hover:bg-hover hover:text-red"
                  title={t("common.delete")}
                  onClick={() => updatePrefs({ voiceDictionary: prefs.voiceDictionary.filter((item) => item !== entry) })}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
            <div className="flex items-center gap-2">
              <TextInput
                value={draft}
                placeholder={t("voice.dictionaryPlaceholder")}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addWord();
                  }
                }}
              />
              <Button onClick={addWord} disabled={!draft.trim()}>
                <Plus size={13} />
                {t("common.add")}
              </Button>
            </div>
          </div>
        </Row>
      </Card>

      <Card title={t("voice.recent")}>
        {prefs.voiceRecent.length === 0 && <div className="text-xs text-fg-faint">{t("voice.recentEmpty")}</div>}
        {prefs.voiceRecent.map((item) => (
          <Row key={`${item.at}`} label={item.text} desc={timeOf(item.at)} />
        ))}
        {prefs.voiceRecent.length > 0 && (
          <div className="mt-2 flex justify-end">
            <Button onClick={() => updatePrefs({ voiceRecent: [] })}>{t("voice.clearRecent")}</Button>
          </div>
        )}
      </Card>
    </div>
  );
}
