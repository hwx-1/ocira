import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, ExternalLink, FolderOpen, Globe, Search, Upload, X } from "lucide-react";
import { invoke, isTauri as detectTauri } from "@tauri-apps/api/core";
import type {
  BrowserAnnotationScreenshot,
  BrowserLinkTarget,
  BrowserSearchEngine
} from "@myagent/protocol-sdk";
import {
  clearBrowserDownloads,
  clearBrowserHistory,
  importBrowserBookmarks,
  loadBrowserHistory,
  parseBookmarksFile,
  removeBrowserHistoryEntry,
  subscribeBrowserHistory,
  type BrowserHistoryEntry
} from "../../../lib/browser";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { relativeTime } from "../../../lib/workspace-types";
import { SettingsTab, SettingsTabs } from "../SettingsTabs";
import { useSettings } from "../context";
import { useSettingsDraft } from "../use-settings-draft";
import { StringList } from "../StringList";
import { Button, Card, DangerConfirm, Note, Row, SectionDescription, Select, Switch, TextInput } from "../primitives";

const isTauri =
  typeof window !== "undefined" &&
  (detectTauri() || "__TAURI_INTERNALS__" in window);

export function BrowserSection() {
  const { lang } = useI18n();
  const { daemon, connected } = useSettings();
  const browser = daemon.settings.browser;
  const homepage = useSettingsDraft(browser.homepage);
  const downloadDir = useSettingsDraft(browser.downloadDir);
  const blocked = !connected || daemon.ready === false || daemon.loading || daemon.saving;
  const [busy, setBusy] = useState<"clear" | "downloads" | "import" | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(true);
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyItems, setHistoryItems] = useState<BrowserHistoryEntry[]>(() => loadBrowserHistory());
  const importInputRef = useRef<HTMLInputElement>(null);

  const save = async (patch: Partial<typeof browser>) => {
    setNotice(null);
    try { await daemon.update({ browser: patch }); }
    catch (err) { setNotice({ tone: "err", text: err instanceof Error ? err.message : String(err) }); }
  };
  const saveHomepage = () => {
    const next = homepage.draft.trim() || daemon.defaults.browser.homepage;
    try {
      const url = new URL(next);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error();
    } catch {
      setNotice({ tone: "err", text: lang === "zh" ? "请输入不含用户名或密码的 HTTP / HTTPS 地址。" : "Enter an HTTP or HTTPS URL without credentials." });
      return;
    }
    if (next !== browser.homepage) void save({ homepage: next });
    else homepage.restore();
  };

  useEffect(() => {
    const sync = () => setHistoryItems(loadBrowserHistory());
    sync();
    return subscribeBrowserHistory(sync);
  }, []);

  const filteredHistory = useMemo(() => {
    const kw = historyQuery.trim().toLowerCase();
    if (!kw) return historyItems;
    return historyItems.filter(
      (item) => item.title.toLowerCase().includes(kw) || item.url.toLowerCase().includes(kw)
    );
  }, [historyItems, historyQuery]);

  const openBuiltInBrowser = (targetUrl?: string) => {
    window.dispatchEvent(
      new CustomEvent("myagent:open-browser", {
        detail: { url: targetUrl || browser.homepage || "https://www.bing.com" }
      })
    );
  };

  const clearBrowsingData = async () => {
    setBusy("clear");
    setNotice(null);
    try {
      if (isTauri) {
        await invoke<number>("browser_clear_data");
      }
      clearBrowserHistory();
      clearBrowserDownloads();
      setNotice({ tone: "ok", text: t("browser.clearDataDone") });
    } catch (err) {
      setNotice({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const handleImportFile = async (file: File) => {
    setBusy("import");
    setNotice(null);
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error(lang === "zh" ? "书签文件不得超过 2 MiB。" : "Bookmark files must be 2 MiB or smaller.");
      const text = await file.text();
      const parsed = parseBookmarksFile(text);
      if (parsed.length === 0) {
        setNotice({ tone: "err", text: t("browser.importEmpty") });
        return;
      }
      const res = importBrowserBookmarks(parsed);
      setNotice({
        tone: "ok",
        text: t("browser.importDone", { imported: res.imported, skipped: res.skipped })
      });
    } catch (err) {
      setNotice({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  const openDownloadsFolder = async () => {
    setBusy("downloads");
    setNotice(null);
    try {
      let dir = browser.downloadDir.trim();
      if (isTauri) {
        dir = await invoke<string>("browser_get_download_dir", {
          custom: dir || null
        });
      }
      if (!dir) {
        setNotice({ tone: "err", text: t("browser.downloadDirFallback") });
        return;
      }
      await daemonRpc.request("fs.openExternal", { path: dir });
    } catch (err) {
      setNotice({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <SectionDescription desc={t("browser.desc")} />

      {notice && <Note tone={notice.tone}>{notice.text}</Note>}
      <SettingsTabs label={t("browser.title")}>
        <SettingsTab value="general" label={t("browser.general")}>
          <Card title={t("browser.title")} right={
              <Button variant="primary" disabled={!browser.enabled} onClick={() => openBuiltInBrowser()}>
                <Globe size={13} />
                {t("browser.launchAction")}
              </Button>
          }>
            <Row label={t("browser.enable")} desc={t("browser.enableDesc")}>
              <Switch
                label={t("browser.enable")}
                checked={browser.enabled}
                disabled={blocked}
                onChange={(enabled) => void save({ enabled })}
              />
            </Row>
            <Row label={t("browser.webLinkTarget")} desc={t("browser.webLinkTargetDesc")}>
              <Select
                label={t("browser.webLinkTarget")}
                value={browser.webLinkTarget}
                disabled={blocked}
                options={[
                  ["external", t("browser.target.external")],
                  ["in-app", t("browser.target.inApp")]
                ]}
                onChange={(webLinkTarget) =>
                  void save({ webLinkTarget: webLinkTarget as BrowserLinkTarget })
                }
              />
            </Row>

            <Row label={t("browser.localLinkTarget")} desc={t("browser.localLinkTargetDesc")}>
              <Select
                label={t("browser.localLinkTarget")}
                value={browser.localLinkTarget}
                disabled={blocked}
                options={[
                  ["in-app", t("browser.target.inApp")],
                  ["external", t("browser.target.external")]
                ]}
                onChange={(localLinkTarget) =>
                  void save({ localLinkTarget: localLinkTarget as BrowserLinkTarget })
                }
              />
            </Row>

            <Row label={t("browser.showFullUrl")} desc={t("browser.showFullUrlDesc")}>
              <Switch
                label={t("browser.showFullUrl")}
                checked={browser.showFullUrl}
                disabled={blocked || !browser.enabled}
                onChange={(showFullUrl) => void save({ showFullUrl })}
              />
            </Row>

            <Row label={t("browser.annotationScreenshot")} desc={t("browser.annotationScreenshotDesc")}>
              <Select
                label={t("browser.annotationScreenshot")}
                value={browser.annotationScreenshot}
                disabled={blocked || !browser.enabled}
                options={[
                  ["always", t("browser.annotation.always")],
                  ["ask", t("browser.annotation.ask")],
                  ["never", t("browser.annotation.never")]
                ]}
                onChange={(annotationScreenshot) =>
                  void save({ annotationScreenshot: annotationScreenshot as BrowserAnnotationScreenshot })
                }
              />
            </Row>

          </Card>
          <Card title={t("browser.data")}>
            <Row label={t("browser.import")}>
                <Button onClick={() => importInputRef.current?.click()} busy={busy === "import"}>
                  <Upload size={12} />
                  {t("browser.import")}
                </Button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept=".html,.htm,.json,.txt"
                  hidden
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    if (file) void handleImportFile(file);
                    event.currentTarget.value = "";
                  }}
                />
            </Row>
            <Row label={t("browser.clearData")} desc={t("browser.clearDataDesc")}>
              <DangerConfirm
                label={t("browser.clearDataAction")}
                title={t("browser.clearDataAction")}
                description={t("browser.clearDataDesc")}
                confirmLabel={lang === "zh" ? "确认清除浏览数据" : "Confirm clear browser data"}
                onConfirm={() => void clearBrowsingData()}
                disabled={busy !== null}
              />
            </Row>

          </Card>
          <Card title={t("browser.navigation")}>
            <Row label={t("browser.homepage")} desc={t("browser.homepageDesc")}>
              <TextInput
                className="w-[260px] max-w-full"
                aria-label={t("browser.homepage")} value={homepage.draft}
                disabled={blocked || !browser.enabled}
                placeholder="https://www.bing.com"
                onChange={e => homepage.setDraft(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter" && homepage.dirty) saveHomepage(); }}
              />
            </Row>
            {homepage.dirty && <div className="flex justify-end gap-2">
              <Button disabled={blocked} onClick={homepage.restore}>{t("common.cancel")}</Button>
              <Button disabled={blocked || !browser.enabled} onClick={saveHomepage}>{t("common.save")}</Button>
            </div>}
            <Row label={t("browser.searchEngine")} desc={t("browser.searchEngineDesc")}>
              <Select
                className="w-[160px]"
                value={browser.searchEngine}
                disabled={blocked || !browser.enabled}
                options={[
                  ["bing", "Bing"],
                  ["google", "Google"],
                  ["duckduckgo", "DuckDuckGo"],
                  ["baidu", "Baidu"]
                ]}
                onChange={(searchEngine) =>
                  void save({ searchEngine: searchEngine as BrowserSearchEngine })
                }
              />
            </Row>
            <Row label={t("browser.downloadDir")} desc={t("browser.downloadDirDesc")}>
              <div className="flex flex-wrap items-center gap-2">
                <TextInput
                  className="w-[220px] max-w-full"
                  aria-label={t("browser.downloadDir")} value={downloadDir.draft}
                  disabled={blocked || !browser.enabled}
                  placeholder="~/Downloads/Ocira"
                  onChange={e => downloadDir.setDraft(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter" && downloadDir.dirty) void save({ downloadDir: downloadDir.draft.trim() }); }}
                />
                {downloadDir.dirty && <Button disabled={blocked || !browser.enabled} onClick={() => void save({ downloadDir: downloadDir.draft.trim() })}>{t("common.save")}</Button>}
                <Button onClick={() => void openDownloadsFolder()} disabled={blocked} busy={busy === "downloads"}>
                  <FolderOpen size={13} />
                  {t("browser.openDownloads")}
                </Button>
              </div>
            </Row>
          </Card>
        </SettingsTab>
        <SettingsTab value="permissions" label={t("browser.permissions")}>
          <Card title={t("browser.security")}>
            <Row label={t("browser.js")} desc={t("browser.jsDesc")}>
              <Switch
                checked={browser.enableJavaScript}
                disabled={blocked || !browser.enabled}
                onChange={(enableJavaScript) => void save({ enableJavaScript })}
              />
            </Row>
            <Row label={t("browser.downloads")} desc={t("browser.downloadsDesc")}>
              <Switch
                checked={browser.allowDownloads}
                disabled={blocked || !browser.enabled}
                onChange={(allowDownloads) => void save({ allowDownloads })}
              />
            </Row>
            <Row label={t("browser.popups")} desc={t("browser.popupsDesc")}>
              <Switch
                checked={browser.allowPopups}
                disabled={blocked || !browser.enabled}
                onChange={(allowPopups) => void save({ allowPopups })}
              />
            </Row>
          </Card>

          {/* 域名访问控制 */}
          <Card title={t("browser.domains")}>
            <Row label={t("browser.blockedDomains")} desc={t("browser.blockedDomainsDesc")} stacked>
              <StringList
                items={browser.blockedDomains}
                placeholder="example.com"
                disabled={blocked || !browser.enabled}
                onChange={(blockedDomains) => void save({ blockedDomains })}
              />
            </Row>
            <Row label={t("browser.allowedDomains")} desc={t("browser.allowedDomainsDesc")} stacked>
              <StringList
                items={browser.allowedDomains}
                placeholder="docs.example.com"
                disabled={blocked || !browser.enabled}
                onChange={(allowedDomains) => void save({ allowedDomains })}
              />
            </Row>
            <Note>
              <span className="inline-flex items-center gap-1">
                <ExternalLink size={11} />
                {t("browser.policyNote")}
              </span>
            </Note>
          </Card>
        </SettingsTab>
        <SettingsTab value="history" label={t("browser.history")}>
          <Card>
            <Row label={t("browser.history")} desc={t("browser.historyDesc")}>
              <Button onClick={() => setHistoryOpen((v) => !v)}>
                {historyOpen ? t("browser.historyClose") : t("browser.historyManage")}
                {historyItems.length > 0 && !historyOpen && (
                  <span className="text-[11px] text-fg-faint tabular-nums">({historyItems.length})</span>
                )}
              </Button>
            </Row>

            {historyOpen && (
              <div className="py-3">
                <div className="mb-2.5 flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search size={12} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint" />
                    <TextInput
                      className="pl-7"
                      value={historyQuery}
                      placeholder={t("browser.historySearch")}
                      onChange={(e) => setHistoryQuery(e.target.value)}
                    />
                  </div>
                  {historyItems.length > 0 && (
                    <DangerConfirm
                      label={t("browser.historyClearAll")}
                      title={t("browser.historyClearAll")}
                      description={lang === "zh"
                        ? "将清空应用内置浏览器的全部访问历史记录，无法恢复。"
                        : "This will clear all browsing history in the built-in browser and cannot be undone."}
                      confirmLabel={lang === "zh" ? "确认清除历史" : "Confirm clear history"}
                      onConfirm={clearBrowserHistory}
                    />
                  )}
                </div>
                {filteredHistory.length === 0 ? (
                  <div className="py-4 text-center text-xs text-fg-faint">{t("browser.historyEmpty")}</div>
                ) : (
                  <div className="max-h-[260px] overflow-y-auto">
                    {filteredHistory.map((item) => (
                      <div
                        key={item.id}
                        className="group flex items-center gap-2 rounded-lg px-2 py-2 text-xs hover:bg-hover"
                      >
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left"
                          onClick={() => openBuiltInBrowser(item.url)}
                          title={item.url}
                        >
                          <div className="truncate font-medium text-fg">{item.title}</div>
                          <div className="truncate text-[11px] text-fg-faint">{item.url}</div>
                        </button>
                        <span className="shrink-0 text-[11px] text-fg-faint tabular-nums">
                          {relativeTime(item.visitedAt)}
                        </span>
                        <button
                          type="button"
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-faint opacity-75 hover:bg-active hover:text-fg hover:opacity-100"
                          onClick={() => openBuiltInBrowser(item.url)}
                          title={t("browser.launchAction")}
                        >
                          <ArrowUpRight size={12} />
                        </button>
                        <button
                          type="button"
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-faint opacity-75 hover:bg-red-bg hover:text-red hover:opacity-100"
                          onClick={() => removeBrowserHistoryEntry(item.id)}
                          title={t("common.delete")}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Card>
        </SettingsTab>
      </SettingsTabs>
    </div>
  );
}
