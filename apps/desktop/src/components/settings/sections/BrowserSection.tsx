import React from "react";
import { t, useI18n } from "../../../lib/i18n";
import { checkBrowserPane } from "../../../lib/selfcheck";
import { useSettings } from "../context";
import { StringList } from "../StringList";
import { Card, Note, Row, SectionHeader, Switch } from "../primitives";

/** 浏览器：内置浏览器 pane 的安全开关与域名黑白名单（由 Rust 侧强制执行） */
export function BrowserSection() {
  useI18n();
  const { daemon, connected } = useSettings();
  const browser = daemon.settings.browser;
  const availability = checkBrowserPane();

  return (
    <div>
      <SectionHeader title={t("browser.title")} desc={t("browser.desc")} />

      <Card title={t("browser.selfcheck")}>
        <Row label={t("browser.selfcheck")} desc={availability.detail}>
          <span className={`text-xs ${availability.ok ? "text-green" : "text-red"}`}>{availability.ok ? "OK" : "✕"}</span>
        </Row>
      </Card>

      <Card title={t("browser.security")}>
        <Row label={t("browser.js")} desc={t("browser.jsDesc")}>
          <Switch
            checked={browser.enableJavaScript}
            disabled={!connected}
            onChange={(enableJavaScript) => void daemon.update({ browser: { enableJavaScript } })}
          />
        </Row>
        <Row label={t("browser.downloads")} desc={t("browser.downloadsDesc")}>
          <Switch
            checked={browser.allowDownloads}
            disabled={!connected}
            onChange={(allowDownloads) => void daemon.update({ browser: { allowDownloads } })}
          />
        </Row>
        <Row label={t("browser.popups")} desc={t("browser.popupsDesc")}>
          <Switch
            checked={browser.allowPopups}
            disabled={!connected}
            onChange={(allowPopups) => void daemon.update({ browser: { allowPopups } })}
          />
        </Row>
      </Card>

      <Card title={t("browser.domains")}>
        <Row label={t("browser.blockedDomains")} desc={t("browser.blockedDomainsDesc")} stacked>
          <StringList
            items={browser.blockedDomains}
            placeholder="example.com"
            disabled={!connected}
            onChange={(blockedDomains) => void daemon.update({ browser: { blockedDomains } })}
          />
        </Row>
        <Row label={t("browser.allowedDomains")} desc={t("browser.allowedDomainsDesc")} stacked>
          <StringList
            items={browser.allowedDomains}
            placeholder="docs.example.com"
            disabled={!connected}
            onChange={(allowedDomains) => void daemon.update({ browser: { allowedDomains } })}
          />
        </Row>
        <Note>{t("browser.policyNote")}</Note>
      </Card>
    </div>
  );
}
