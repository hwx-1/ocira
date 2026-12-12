import React, { useEffect, useState } from "react";
import { ExternalLink, FolderOpen, Globe, Trash2 } from "lucide-react";
import { invoke, isTauri as detectTauri } from "@tauri-apps/api/core";
import type { BrowserSearchEngine } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { t, useI18n } from "../../../lib/i18n";
import { useSettings } from "../context";
import { StringList } from "../StringList";
import { Button, Card, Note, Row, SectionHeader, Select, Switch, TextInput } from "../primitives";

const isTauri =
  typeof window !== "undefined" &&
  (detectTauri() || "__TAURI_INTERNALS__" in window);

/** 浏览器：内置浏览器总开关、导航/搜索、下载目录、浏览数据清理、安全策略与域名黑白名单 */
export function BrowserSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const browser = daemon.settings.browser;
  const [homepage, setHomepage] = useState(browser.homepage);
  const [downloadDir, setDownloadDir] = useState(browser.downloadDir);
  const [busy, setBusy] = useState<"clear" | "downloads" | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  useEffect(() => setHomepage(browser.homepage), [browser.homepage]);
  useEffect(() => setDownloadDir(browser.downloadDir), [browser.downloadDir]);

  const openBuiltInBrowser = () => {
    window.dispatchEvent(
      new CustomEvent("myagent:open-browser", {
        detail: { url: browser.homepage || "https://www.bing.com" }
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
      setNotice({ tone: "ok", text: t("browser.clearDataDone") });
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
      <SectionHeader title={t("browser.title")} desc={t("browser.desc")} />

      <Card title={t("browser.general")}>
        <Row label={t("browser.enable")} desc={t("browser.enableDesc")}>
          <Switch
            checked={browser.enabled}
            disabled={!connected}
            onChange={(enabled) => void daemon.update({ browser: { enabled } })}
          />
        </Row>
        <Row label={t("browser.launch")} desc={t("browser.launchDesc")}>
          <Button variant="primary" disabled={!browser.enabled} onClick={openBuiltInBrowser}>
            <Globe size={13} />
            {t("browser.launchAction")}
          </Button>
        </Row>
        <Row label={t("browser.clearData")} desc={t("browser.clearDataDesc")}>
          <Button onClick={() => void clearBrowsingData()} busy={busy === "clear"}>
            <Trash2 size={13} />
            {t("browser.clearDataAction")}
          </Button>
        </Row>
        {notice && <Note tone={notice.tone}>{notice.text}</Note>}
      </Card>

      <Card title={t("browser.navigation")}>
        <Row label={t("browser.homepage")} desc={t("browser.homepageDesc")}>
          <TextInput
            className="w-[280px] max-w-full"
            value={homepage}
            disabled={!connected || !browser.enabled}
            placeholder="https://www.bing.com"
            onChange={(e) => setHomepage(e.target.value)}
            onBlur={() => {
              const next = homepage.trim() || "https://www.bing.com";
              setHomepage(next);
              if (next !== browser.homepage) void daemon.update({ browser: { homepage: next } });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
        </Row>
        <Row label={t("browser.searchEngine")} desc={t("browser.searchEngineDesc")}>
          <Select
            className="w-[180px]"
            value={browser.searchEngine}
            disabled={!connected || !browser.enabled}
            options={[
              ["bing", "Bing"],
              ["google", "Google"],
              ["duckduckgo", "DuckDuckGo"],
              ["baidu", "Baidu"]
            ]}
            onChange={(searchEngine) =>
              void daemon.update({ browser: { searchEngine: searchEngine as BrowserSearchEngine } })
            }
          />
        </Row>
        <Row label={t("browser.downloadDir")} desc={t("browser.downloadDirDesc")}>
          <div className="flex flex-wrap items-center gap-2">
            <TextInput
              className="w-[240px] max-w-full"
              value={downloadDir}
              disabled={!connected || !browser.enabled}
              placeholder="~/Downloads/Ocira"
              onChange={(e) => setDownloadDir(e.target.value)}
              onBlur={() => {
                const next = downloadDir.trim();
                if (next !== browser.downloadDir) void daemon.update({ browser: { downloadDir: next } });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
            />
            <Button onClick={() => void openDownloadsFolder()} disabled={!connected} busy={busy === "downloads"}>
              <FolderOpen size={13} />
              {t("browser.openDownloads")}
            </Button>
          </div>
        </Row>
      </Card>

      <Card title={t("browser.security")}>
        <Row label={t("browser.js")} desc={t("browser.jsDesc")}>
          <Switch
            checked={browser.enableJavaScript}
            disabled={!connected || !browser.enabled}
            onChange={(enableJavaScript) => void daemon.update({ browser: { enableJavaScript } })}
          />
        </Row>
        <Row label={t("browser.downloads")} desc={t("browser.downloadsDesc")}>
          <Switch
            checked={browser.allowDownloads}
            disabled={!connected || !browser.enabled}
            onChange={(allowDownloads) => void daemon.update({ browser: { allowDownloads } })}
          />
        </Row>
        <Row label={t("browser.popups")} desc={t("browser.popupsDesc")}>
          <Switch
            checked={browser.allowPopups}
            disabled={!connected || !browser.enabled}
            onChange={(allowPopups) => void daemon.update({ browser: { allowPopups } })}
          />
        </Row>
      </Card>

      <Card title={t("browser.domains")}>
        <Row label={t("browser.blockedDomains")} desc={t("browser.blockedDomainsDesc")} stacked>
          <StringList
            items={browser.blockedDomains}
            placeholder="example.com"
            disabled={!connected || !browser.enabled}
            onChange={(blockedDomains) => void daemon.update({ browser: { blockedDomains } })}
          />
        </Row>
        <Row label={t("browser.allowedDomains")} desc={t("browser.allowedDomainsDesc")} stacked>
          <StringList
            items={browser.allowedDomains}
            placeholder="docs.example.com"
            disabled={!connected || !browser.enabled}
            onChange={(allowedDomains) => void daemon.update({ browser: { allowedDomains } })}
          />
        </Row>
        <Note>
          <span className="inline-flex items-center gap-1">
            <ExternalLink size={11} />
            {t("browser.policyNote")}
          </span>
        </Note>
      </Card>
    </div>
  );
}
