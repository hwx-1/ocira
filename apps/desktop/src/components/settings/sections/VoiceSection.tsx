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
import { SettingsTab, SettingsTabs } from "../SettingsTabs";
import { useSettings } from "../context";
import { useSettingsDraft } from "../use-settings-draft";
import { Button, Card, KeyRecorder, Note, Row, SectionDescription, Segmented, Select, TextInput } from "../primitives";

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
  const { lang } = useI18n();
  const { daemon, prefs, updatePrefs, connected } = useSettings();
  const voice = daemon.settings.voice;
  const [recording, setRecording] = useState(false);
  const [endpoints, setEndpoints] = useState<EndpointStatusView[]>([]);
  const [draft, setDraft] = useState("");
  const whisper = useSettingsDraft(voice.whisperPath);
  const language = useSettingsDraft(voice.language);
  const [diagnosticError, setDiagnosticError] = useState<string | null>(null);
  const [channelError, setChannelError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testingMic, setTestingMic] = useState(false);
  const [loadingEndpoints, setLoadingEndpoints] = useState(false);
  const disabled = !connected || daemon.ready === false || daemon.loading || daemon.saving;
  const updateVoice = async (patch: Partial<typeof voice>) => {
    setChannelError(null);
    try { await daemon.update({ voice: patch }); }
    catch (err) { setChannelError(err instanceof Error ? err.message : String(err)); }
  };
  const [mic, setMic] = useState<CheckState | null>(null);
  const [hotkey, setHotkey] = useState<CheckState>(() => getHotkeyStatus());
  const [engineCheck, setEngineCheck] = useState<SelfCheckResult | null>(null);

  useEffect(() => subscribeHotkeyStatus(() => setHotkey(getHotkeyStatus())), []);

  const runSelfCheck = useCallback(async () => {
    if (testing) return;
    setTesting(true); setDiagnosticError(null);
    try {
      setMic(await checkMicrophonePermission());
      if (connected) setEngineCheck(await daemonRpc.request<SelfCheckResult>("system.selfcheck", {}));
      else setEngineCheck(null);
    } catch (err) {
      setEngineCheck(null);
      setDiagnosticError(err instanceof Error ? err.message : String(err));
    } finally { setTesting(false); }
  }, [connected, testing]);

  const loadEndpoints = useCallback(async () => {
    if (!connected) { setEndpoints([]); return; }
    setLoadingEndpoints(true); setChannelError(null);
    try {
      const snap = await daemonRpc.request<{ endpoints: EndpointStatusView[] }>("models.snapshot", {});
      setEndpoints((snap.endpoints ?? []).filter(ep => ep.enabled && ep.providerType === "openai-compatible"));
    } catch (err) {
      setChannelError(err instanceof Error ? err.message : String(err));
    } finally { setLoadingEndpoints(false); }
  }, [connected]);

  useEffect(() => { void loadEndpoints(); }, [loadEndpoints]);

  const addWord = () => {
    const value = draft.trim();
    if (!value || prefs.voiceDictionary.includes(value)) return;
    updatePrefs({ voiceDictionary: [...prefs.voiceDictionary, value] });
    setDraft("");
  };

  return (
    <div>
      <SectionDescription desc={t("voice.desc")} />

      <SettingsTabs label={t("voice.title")}>
        <SettingsTab value="record" label={t("voice.recording")}>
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

          {diagnosticError && <p role="alert" className="m-0 text-xs text-red">{diagnosticError}</p>}
          <Card
            title={t("voice.channel")}
            right={
              <Button onClick={() => void loadEndpoints()} disabled={!connected} busy={loadingEndpoints}>
                <RefreshCw size={13} />
                {t("common.refresh")}
              </Button>
            }
          >
            <Row label={t("voice.whisperPath")} desc={t("voice.whisperPathDesc")}>
              <div className="flex flex-wrap items-center gap-2">
                <TextInput aria-label={t("voice.whisperPath")} className="w-[220px] max-w-full" value={whisper.draft}
                  disabled={disabled} placeholder="/opt/homebrew/bin/whisper" onChange={e => whisper.setDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === "Enter" && whisper.dirty && !disabled) void updateVoice({ whisperPath: whisper.draft.trim() });
                    else if (e.key === "Escape" && whisper.dirty) { e.stopPropagation(); whisper.restore(); }
                  }} />
                {whisper.dirty && <Button disabled={disabled} onClick={whisper.restore}>{t("common.cancel")}</Button>}
                <Button disabled={disabled || !whisper.dirty} onClick={() => void updateVoice({ whisperPath: whisper.draft.trim() })}>{t("common.save")}</Button>
              </div>
            </Row>
            <Row label={t("voice.endpoint")} desc={t("voice.endpointDesc")}>
              <Select
                className="w-[260px]"
                value={voice.endpointId}
                disabled={disabled || loadingEndpoints || Boolean(voice.whisperPath.trim())}
                options={[["", t("voice.endpointAuto")],
                  ...(voice.endpointId && !endpoints.some(ep => ep.endpointId === voice.endpointId)
                    ? [[voice.endpointId, lang === "zh" ? `${voice.endpointId}（当前未列出）` : `${voice.endpointId} (not listed)`] as [string,string]] : []),
                  ...endpoints.map(ep => [ep.endpointId, ep.logicalModelId] as [string, string])]}
                onChange={endpointId => void updateVoice({ endpointId })}
              />
            </Row>
            <Row label={t("voice.language")} desc={t("voice.languageDesc")}>
              <div className="flex flex-wrap items-center gap-2">
                <TextInput aria-label={t("voice.language")} className="w-[120px]" value={language.draft}
                  disabled={disabled} placeholder="zh" onChange={e => language.setDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === "Enter" && language.dirty && !disabled) void updateVoice({ language: language.draft.trim() });
                    else if (e.key === "Escape" && language.dirty) { e.stopPropagation(); language.restore(); }
                  }} />
                {language.dirty && <Button disabled={disabled} onClick={language.restore}>{t("common.cancel")}</Button>}
                <Button disabled={disabled || !language.dirty} onClick={() => void updateVoice({ language: language.draft.trim() })}>{t("common.save")}</Button>
              </div>
            </Row>
            {channelError && <p role="alert" className="m-0 text-xs text-red">{channelError}</p>}
          </Card>

          <Card
            title={t("voice.selfcheck")}
            right={
              <Button onClick={() => void runSelfCheck()} disabled={testing} busy={testing}>
                <RefreshCw size={13} />
                {t("voice.selfcheckRun")}
              </Button>
            }
          >
            <Row label={t("voice.selfcheckMic")} desc={mic?.detail}>
              <span className={`text-xs ${mic?.ok ? "text-green" : "text-red"}`}>{mic ? (mic.ok ? "OK" : "✕") : "…"}</span>
              <Button
                busy={testingMic}
                disabled={testingMic}
                onClick={() => {
                  setTestingMic(true);
                  setDiagnosticError(null);
                  void testMicrophone()
                    .then(setMic)
                    .catch((err) => setDiagnosticError(err instanceof Error ? err.message : String(err)))
                    .finally(() => setTestingMic(false));
                }}
              >
                {t("voice.selfcheckMicTest")}
              </Button>
            </Row>
            <Row label={t("voice.selfcheckHotkey")} desc={hotkey.detail}>
              <span className={`text-xs ${hotkey.ok ? "text-green" : "text-red"}`}>{hotkey.ok ? "OK" : "✕"}</span>
            </Row>
            <Row label={t("voice.selfcheckChannel")} desc={engineCheck?.voice.detail}>
              <span className={`text-xs ${engineCheck?.voice.ok ? "text-green" : "text-red"}`}>
                {engineCheck ? (engineCheck.voice.ok ? "OK" : "✕") : "…"}
              </span>
            </Row>
          </Card>
        </SettingsTab>
        <SettingsTab value="dictionary" label={t("voice.dictionary")}>
          <Card title={t("voice.dictionary")}>
            <Row label={t("voice.dictionary")} desc={t("voice.dictionaryDesc")} stacked>
              <div className="flex flex-col gap-1.5">
                {prefs.voiceDictionary.length === 0 && <div className="text-xs text-fg-faint">{t("voice.dictionaryEmpty")}</div>}
                {prefs.voiceDictionary.map((entry) => (
                  <div key={entry} className="flex items-center gap-2 py-2 text-xs">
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
        </SettingsTab>
        <SettingsTab value="recent" label={t("voice.recent")}>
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
        </SettingsTab>
      </SettingsTabs>
    </div>
  );
}
