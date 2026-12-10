import React from "react";
import { Download, Upload } from "lucide-react";
import { t, useI18n } from "../../../lib/i18n";
import type { DesktopPrefs } from "../../../lib/prefs";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, Segmented, TextInput } from "../primitives";

const ACCENTS: Array<{ id: DesktopPrefs["accent"]; color: string }> = [
  { id: "ink", color: "#0d0d0d" },
  { id: "blue", color: "#0969da" },
  { id: "green", color: "#1a7f37" },
  { id: "purple", color: "#8250df" }
];

type ThemeFile = Pick<DesktopPrefs, "theme" | "accent" | "background" | "sidebarBackground" | "fontSize">;

/** 外观：主题 / 强调色 / 背景色 / 字号 / 主题导入导出 */
export function AppearanceSection() {
  useI18n();
  const { prefs, updatePrefs } = useSettings();
  const [message, setMessage] = React.useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const fileRef = React.useRef<HTMLInputElement>(null);

  const exportTheme = () => {
    const payload: ThemeFile = {
      theme: prefs.theme,
      accent: prefs.accent,
      background: prefs.background,
      sidebarBackground: prefs.sidebarBackground,
      fontSize: prefs.fontSize
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "ocira-theme.json";
    a.click();
    URL.revokeObjectURL(url);
    setMessage({ tone: "ok", text: t("appearance.export") });
  };

  const importTheme = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text()) as Partial<ThemeFile>;
      const patch: Partial<ThemeFile> = {};
      if (parsed.theme === "system" || parsed.theme === "light" || parsed.theme === "dark") patch.theme = parsed.theme;
      if (ACCENTS.some((a) => a.id === parsed.accent)) patch.accent = parsed.accent;
      if (parsed.fontSize === "s" || parsed.fontSize === "m" || parsed.fontSize === "l") patch.fontSize = parsed.fontSize;
      if (typeof parsed.background === "string") patch.background = parsed.background;
      if (typeof parsed.sidebarBackground === "string") patch.sidebarBackground = parsed.sidebarBackground;
      if (Object.keys(patch).length === 0) throw new Error("文件里没有可识别的外观字段");
      updatePrefs(patch);
      setMessage({ tone: "ok", text: t("appearance.import") });
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    }
  };

  return (
    <div>
      <SectionHeader title={t("appearance.title")} desc={t("appearance.desc")} />

      <Card>
        <Row label={t("appearance.theme")}>
          <Segmented
            value={prefs.theme}
            options={[
              ["system", t("appearance.theme.system")],
              ["light", t("appearance.theme.light")],
              ["dark", t("appearance.theme.dark")]
            ]}
            onChange={(theme) => updatePrefs({ theme })}
          />
        </Row>
        <Row label={t("appearance.accent")}>
          <div className="flex gap-2">
            {ACCENTS.map((a) => (
              <button
                type="button"
                key={a.id}
                title={t(`appearance.accent.${a.id}`)}
                aria-label={t(`appearance.accent.${a.id}`)}
                className={`h-[22px] w-[22px] rounded-full border-2 ${
                  prefs.accent === a.id ? "border-surface ring-2 ring-accent" : "border-transparent"
                }`}
                style={{ background: a.color, boxShadow: "inset 0 0 0 1px rgb(0 0 0 / 0.12)" }}
                onClick={() => updatePrefs({ accent: a.id })}
              />
            ))}
          </div>
        </Row>
        <Row label={t("appearance.fontSize")}>
          <Segmented
            value={prefs.fontSize}
            options={[
              ["s", t("appearance.fontSize.s")],
              ["m", t("appearance.fontSize.m")],
              ["l", t("appearance.fontSize.l")]
            ]}
            onChange={(fontSize) => updatePrefs({ fontSize })}
          />
        </Row>
      </Card>

      <Card title={t("appearance.background")}>
        <Row label={t("appearance.background")} desc={t("appearance.backgroundDesc")} stacked>
          <div className="flex items-center gap-2">
            <input
              type="color"
              className="h-7 w-9 shrink-0 cursor-pointer rounded border border-line-strong bg-surface p-0.5"
              value={prefs.background || "#ffffff"}
              onChange={(e) => updatePrefs({ background: e.target.value })}
            />
            <TextInput
              value={prefs.background}
              placeholder="#ffffff"
              onChange={(e) => updatePrefs({ background: e.target.value })}
            />
            {prefs.background && <Button onClick={() => updatePrefs({ background: "" })}>{t("common.reset")}</Button>}
          </div>
        </Row>
        <Row label={t("appearance.sidebarBackground")} desc={t("appearance.backgroundDesc")} stacked>
          <div className="flex items-center gap-2">
            <input
              type="color"
              className="h-7 w-9 shrink-0 cursor-pointer rounded border border-line-strong bg-surface p-0.5"
              value={prefs.sidebarBackground || "#f9f9f9"}
              onChange={(e) => updatePrefs({ sidebarBackground: e.target.value })}
            />
            <TextInput
              value={prefs.sidebarBackground}
              placeholder="#f9f9f9"
              onChange={(e) => updatePrefs({ sidebarBackground: e.target.value })}
            />
            {prefs.sidebarBackground && <Button onClick={() => updatePrefs({ sidebarBackground: "" })}>{t("common.reset")}</Button>}
          </div>
        </Row>
      </Card>

      <Card title={t("appearance.export")}>
        <Row label={t("appearance.export")} desc={t("appearance.exportDesc")}>
          <Button onClick={exportTheme}>
            <Download size={13} />
            {t("appearance.export")}
          </Button>
        </Row>
        <Row label={t("appearance.import")}>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void importTheme(file);
              e.target.value = "";
            }}
          />
          <Button onClick={() => fileRef.current?.click()}>
            <Upload size={13} />
            {t("appearance.import")}
          </Button>
        </Row>
        {message && <Note tone={message.tone}>{message.text}</Note>}
      </Card>
    </div>
  );
}
