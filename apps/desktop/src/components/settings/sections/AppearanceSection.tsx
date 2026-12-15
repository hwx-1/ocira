import React, { useEffect, useRef, useState } from "react";
import { Clipboard, Download, RotateCcw, Upload } from "lucide-react";
import { useI18n } from "../../../lib/i18n";
import {
  DEFAULT_PREFS,
  displayUiFontSize,
  fontSizeRange,
  parseBackgroundColor,
  parseFontFamily,
  parseHexColor,
  parseThemeFile,
  resolveTheme,
  themePalette,
  themePreferences,
  type AccentPref,
  type ThemeMode
} from "../../../lib/prefs";
import { useSettings } from "../context";
import { Button, Card, Note, Row, SectionHeader, Segmented, Switch, TextInput } from "../primitives";

const ACCENTS: Array<{ id: AccentPref; color: string }> = [
  { id: "ink", color: "#0d0d0d" },
  { id: "blue", color: "#0969da" },
  { id: "green", color: "#1a7f37" },
  { id: "purple", color: "#8250df" }
];

function AppearanceInput({ label, value, placeholder, parse, onChange, error }: {
  label: string;
  value: string;
  placeholder?: string;
  parse: (value: string) => string | undefined;
  onChange: (value: string) => void;
  error: string;
}) {
  const [draft, setDraft] = useState(value);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setDraft(value);
    setInvalid(false);
  }, [value]);

  function commit() {
    const parsed = parse(draft);
    setInvalid(parsed === undefined);
    if (parsed !== undefined) {
      setDraft(parsed);
      if (parsed !== value) onChange(parsed);
    }
  }

  return (
    <div className="w-44 min-w-0 max-w-full">
      <TextInput
        aria-label={label}
        aria-invalid={invalid}
        value={draft}
        placeholder={placeholder}
        onChange={(event) => { setDraft(event.target.value); setInvalid(false); }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            setDraft(value);
            setInvalid(false);
          }
        }}
      />
      {invalid && <p role="alert" className="mb-0 mt-1 text-[11px] text-red">{error}</p>}
    </div>
  );
}

function ColorSetting({ label, value, fallback, onChange, background }: {
  label: string;
  value: string;
  fallback: string;
  onChange: (value: string) => void;
  background?: boolean;
}) {
  const { t } = useI18n();
  return (
    <Row label={label}>
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        <input
          type="color"
          aria-label={t("appearance.pickColor", { label })}
          className="h-8 w-10 shrink-0 cursor-pointer rounded-md border-0 bg-subtle p-0.5"
          value={parseHexColor(value) || fallback}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
        <AppearanceInput label={label} value={value} placeholder={fallback}
          parse={background ? parseBackgroundColor : parseHexColor}
          onChange={onChange} error={t(background ? "appearance.invalidBackground" : "appearance.invalidColor")} />
        {value && <Button onClick={() => onChange("")}>{t("common.reset")}</Button>}
      </div>
    </Row>
  );
}

function SizeSetting({ label, value, custom, onChange }: {
  label: string;
  value: number;
  custom: boolean;
  onChange: (value: number | null) => void;
}) {
  const { t } = useI18n();
  return (
    <Row label={label}>
      <input type="range" aria-label={label} min={fontSizeRange[0]} max={fontSizeRange[1]} value={value}
        className="w-28 accent-accent" onChange={(event) => onChange(event.currentTarget.valueAsNumber)} />
      <output className="w-10 text-right text-xs tabular-nums text-fg-muted">{value} px</output>
      {custom && <Button onClick={() => onChange(null)}>{t("common.reset")}</Button>}
    </Row>
  );
}

export function AppearanceSection() {
  const { t } = useI18n();
  const { prefs, updatePrefs } = useSettings();
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [editingMode, setEditingMode] = useState<ThemeMode | null>(null);
  const [systemMode, setSystemMode] = useState(() => resolveTheme("system"));
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSystemMode(mq.matches ? "dark" : "light");
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    mq.addListener?.(onChange);
    return () => mq.removeListener?.(onChange);
  }, []);
  const mode = editingMode ?? (prefs.theme === "system" ? systemMode : prefs.theme);
  const paletteKey = mode === "light" ? "lightPalette" : "darkPalette";
  const palette = themePalette(prefs, mode);
  const dark = mode === "dark";
  const accent = palette.accentColor || (dark && palette.accent === "ink" ? "#ececec" : ACCENTS.find(({ id }) => id === palette.accent)?.color ?? "#0969da");
  const updatePalette = (patch: Partial<typeof palette>) => updatePrefs({ [paletteKey]: { ...prefs[paletteKey], ...patch } });
  const themeJson = () => JSON.stringify(themePreferences(prefs), null, 2);

  const exportTheme = () => {
    const url = URL.createObjectURL(new Blob([themeJson()], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "ocira-theme.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const copyTheme = async () => {
    try {
      await navigator.clipboard.writeText(themeJson());
      setMessage({ tone: "ok", text: t("common.copied") });
    } catch (err) {
      setMessage({ tone: "err", text: String(err) });
    }
  };

  const importTheme = async (file: File) => {
    try {
      if (file.size > 64 * 1024) throw new Error(t("appearance.invalidTheme"));
      const patch = parseThemeFile(JSON.parse(await file.text()));
      if (Object.keys(patch).length === 0) throw new Error(t("appearance.invalidTheme"));
      updatePrefs(patch);
      setEditingMode(null);
      setMessage({ tone: "ok", text: t("appearance.imported") });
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
            onChange={(theme) => { setEditingMode(null); updatePrefs({ theme }); }}
          />
        </Row>
        <Row label={t("appearance.palette")}>
          <Segmented value={mode}
            options={[["light", t("appearance.theme.light")], ["dark", t("appearance.theme.dark")]]}
            onChange={setEditingMode} />
        </Row>
        <Row label={t("appearance.accent")}>
          <div className="flex gap-2">
            {ACCENTS.map((accent) => (
              <button type="button" key={accent.id}
                title={t(`appearance.accent.${accent.id}`)}
                aria-label={t(`appearance.accent.${accent.id}`)}
                aria-pressed={!palette.accentColor && palette.accent === accent.id}
                className={`h-6 w-6 rounded-full border-2 ${!palette.accentColor && palette.accent === accent.id
                  ? "border-surface ring-2 ring-accent" : "border-transparent"}`}
                style={{ background: dark && accent.id === "ink" ? "#ececec" : accent.color }}
                onClick={() => updatePalette({ accent: accent.id, accentColor: "" })}
              />
            ))}
          </div>
        </Row>
        <ColorSetting label={t("appearance.customAccent")} value={palette.accentColor} fallback={accent}
          onChange={(accentColor) => updatePalette({ accentColor })} />
        <ColorSetting label={t("appearance.background")} value={palette.background} fallback={dark ? "#212121" : "#ffffff"}
          background onChange={(background) => updatePalette({ background })} />
        <ColorSetting label={t("appearance.foreground")} value={palette.foreground} fallback={dark ? "#ededed" : "#0d0d0d"}
          onChange={(foreground) => updatePalette({ foreground })} />
        <ColorSetting label={t("appearance.sidebarBackground")} value={palette.sidebarBackground} fallback={dark ? "#181818" : "#f9f9f9"}
          background onChange={(sidebarBackground) => updatePalette({ sidebarBackground })} />
        <Row label={t("appearance.themeContrast")}>
          <input type="range" aria-label={t("appearance.themeContrast")} min={0} max={100}
            className="w-28 accent-accent" value={palette.themeContrast ?? 50}
            onChange={(event) => updatePalette({ themeContrast: event.currentTarget.valueAsNumber })} />
          <output className="w-10 text-right text-xs tabular-nums text-fg-muted">{palette.themeContrast ?? 50}</output>
          {palette.themeContrast != null && <Button onClick={() => updatePalette({ themeContrast: null })}>{t("common.reset")}</Button>}
        </Row>
        <Row label={t("appearance.translucentSidebar")}>
          <Switch label={t("appearance.translucentSidebar")} checked={palette.sidebarTranslucent}
            onChange={(sidebarTranslucent) => updatePalette({ sidebarTranslucent })} />
        </Row>
        <Row label={t("appearance.pointerCursors")}>
          <Switch label={t("appearance.pointerCursors")} checked={prefs.pointerCursors}
            onChange={(pointerCursors) => updatePrefs({ pointerCursors })} />
        </Row>
      </Card>

      <Card title={t("appearance.typography")}>
        <Row label={t("appearance.uiFontFamily")}>
          <AppearanceInput label={t("appearance.uiFontFamily")} value={palette.uiFontFamily}
            placeholder={t("appearance.systemFont")} parse={parseFontFamily} error={t("appearance.invalidFont")}
            onChange={(uiFontFamily) => updatePalette({ uiFontFamily })} />
        </Row>
        <SizeSetting label={t("appearance.uiFontSize")} value={displayUiFontSize(prefs)}
          custom={prefs.uiFontSize !== null || prefs.fontSize !== "m"}
          onChange={(uiFontSize) => updatePrefs({ uiFontSize, fontSize: "m" })} />
        <Row label={t("appearance.codeFontFamily")}>
          <AppearanceInput label={t("appearance.codeFontFamily")} value={palette.codeFontFamily}
            placeholder={t("appearance.systemFont")} parse={parseFontFamily} error={t("appearance.invalidFont")}
            onChange={(codeFontFamily) => updatePalette({ codeFontFamily })} />
        </Row>
        <SizeSetting label={t("appearance.codeFontSize")} value={prefs.codeFontSize ?? 13}
          custom={prefs.codeFontSize !== null} onChange={(codeFontSize) => updatePrefs({ codeFontSize })} />
      </Card>

      <Card title={t("appearance.preview")}>
        <div className="mt-3 flex flex-wrap items-center gap-4 rounded-lg px-3.5 py-3" style={{
          background: palette.sidebarBackground || (dark ? "#181818" : "#f9f9f9"),
          color: palette.foreground || (dark ? "#ededed" : "#0d0d0d"),
          fontFamily: palette.uiFontFamily || undefined
        }}>
          <span className="font-medium">Ocira</span>
          <code className="rounded-md px-2 py-1 font-code" style={{
            background: palette.background || (dark ? "#212121" : "#ffffff"),
            fontFamily: palette.codeFontFamily || undefined
          }}>git status</code>
          <span aria-label={t("appearance.accent")} className="ml-auto size-4 rounded-full" style={{ background: accent }} />
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button onClick={exportTheme}><Download size={13} /> {t("appearance.export")}</Button>
          <Button onClick={() => void copyTheme()}><Clipboard size={13} /> {t("appearance.copy")}</Button>
          <Button onClick={() => fileRef.current?.click()}><Upload size={13} /> {t("appearance.import")}</Button>
          <Button onClick={() => { updatePrefs(themePreferences(DEFAULT_PREFS)); setMessage(null); setEditingMode(null); }}>
            <RotateCcw size={13} /> {t("appearance.reset")}
          </Button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) void importTheme(file);
              event.currentTarget.value = "";
            }} />
        </div>
        {message && <Note tone={message.tone}>{message.text}</Note>}
      </Card>
    </div>
  );
}
