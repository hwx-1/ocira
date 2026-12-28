import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Clipboard, Download, Monitor, Moon, Pipette, RotateCcw, Sun, Upload } from "lucide-react";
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
import { Button, Card, Note, Row, SectionDescription, Select, Switch, TextInput } from "../primitives";

const ACCENTS: Array<{ id: AccentPref; color: string }> = [
  { id: "coral", color: "#ff6a4a" },
  { id: "ink", color: "#16181d" },
  { id: "blue", color: "#3b5bdb" },
  { id: "green", color: "#13875e" },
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
    <div className="w-48 min-w-0 max-w-full">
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

function ThemePreview({ theme }: { theme: "light" | "dark" | "system" }) {
  const clip = React.useId();
  function scene(dark: boolean) {
    const ink = dark ? "#9ca3b4" : "#8b919e";
    const soft = dark ? "#313748" : "#e6e6e0";
    const accent = dark ? "#ff6a4a" : "#e85435";
    const selection = dark ? "#2c1b19" : "#fff0ec";
    return <g>
      <rect width="232" height="108" fill={theme === "system" ? "#262b36" : dark ? "#0c0d10" : "#f2f2ee"} />
      <rect x="16" y="14" width="200" height="86" rx="7" fill={dark ? "#15181f" : "#ffffff"} stroke={dark ? "#222632" : "#e6e6e0"} />
      <path d="M22 14H71V100H22Q16 100 16 94V20Q16 14 22 14" fill={dark ? "#111318" : "#f8f8f5"} />
      {[25, 32, 39].map((x, idx) => <circle key={x} cx={x} cy="23" r="2" fill={["#ff5f56", "#ffbd2e", "#27c93f"][idx]} />)}
      <rect x="21" y="33" width="45" height="10" rx="3" fill={selection} />
      {[38, 50, 62, 74].map((y, i) => <g key={y}>
        <rect x="25" y={y - 2} width="4" height="4" rx="1" fill={i ? ink : accent} />
        <rect x="33" y={y - 2} width={[27, 30, 30, 23][i]} height="4" rx="2" fill={i ? soft : accent} />
      </g>)}
      <rect x="83" y="23" width="39" height="5" rx="2" fill={ink} />
      <rect x="143" y="35" width="60" height="14" rx="7" fill={selection} />
      <circle cx="88" cy="59" r="4.5" fill={accent} />
      <rect x="97" y="56" width="101" height="3.5" rx="2" fill={ink} />
      <rect x="97" y="64" width="73" height="3.5" rx="2" fill={soft} />
      <rect x="83" y="76" width="122" height="15" rx="5" stroke={soft} fill={dark ? "#1c2029" : "#f4f4f0"} />
      <circle cx="196" cy="83.5" r="5" fill={accent} />
    </g>;
  }
  return <svg aria-hidden viewBox="0 0 232 108" className="settings-preview">
    {scene(theme === "dark")}
    {theme === "system" && <>
      <clipPath id={clip}><rect x="116" width="116" height="108" /></clipPath>
      <g clipPath={`url(#${clip})`}>{scene(true)}</g>
    </>}
  </svg>;
}

function SizeSetting({ label, value, custom, onChange }: {
  label: string;
  value: number;
  custom: boolean;
  onChange: (value: number | null) => void;
}) {
  const { t } = useI18n();
  return (
    <Select label={label} className="w-24" value={String(value)}
      options={[
        ...Array.from({ length: fontSizeRange[1] - fontSizeRange[0] + 1 }, (_, i): [string, string] => {
          const size = fontSizeRange[0] + i;
          return [String(size), `${size} px`];
        }),
        ...(custom ? [["reset", t("common.reset")] as [string, string]] : [])
      ]}
      onChange={size => onChange(size === "reset" ? null : Number(size))} />
  );
}

export function AppearanceSection() {
  const { t } = useI18n();
  const { prefs, updatePrefs, tabRequest } = useSettings();
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [advanced, setAdvanced] = useState(tabRequest?.value === "colors");
  const backRef = useRef<HTMLButtonElement>(null);
  const showColors = (open: boolean) => {
    setAdvanced(open);
    setEditingMode(null);
    setMessage(null);
    window.requestAnimationFrame(() => {
      backRef.current?.closest("main")?.scrollTo(0, 0);
      backRef.current?.focus({ preventScroll: true });
    });
  };
  const fileRef = useRef<HTMLInputElement>(null);
  const [editingMode, setEditingMode] = useState<ThemeMode | null>(null);
  useEffect(() => {
    if (tabRequest) {
      setEditingMode(null);
      setAdvanced(tabRequest.value === "colors");
    }
  }, [tabRequest]);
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
  const accent = palette.accentColor || (dark && palette.accent === "ink"
    ? "#f3f4f7"
    : !dark && palette.accent === "coral"
      ? "#e85435"
      : ACCENTS.find(({ id }) => id === palette.accent)?.color ?? "#ff6a4a");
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

  const typography = (
    <Card key={`fonts-${mode}`} title={t("appearance.typography")}>
      <Row label={<span className="settings-font-label"><span aria-hidden>Aa</span>{t("appearance.uiFontFamily")}</span>}>
        <AppearanceInput label={t("appearance.uiFontFamily")} value={palette.uiFontFamily}
          placeholder={t("appearance.systemFont")} parse={parseFontFamily} error={t("appearance.invalidFont")}
          onChange={(uiFontFamily) => updatePalette({ uiFontFamily })} />
        <SizeSetting label={t("appearance.uiFontSize")} value={displayUiFontSize(prefs)}
          custom={prefs.uiFontSize !== null || prefs.fontSize !== "m"}
          onChange={(uiFontSize) => updatePrefs({ uiFontSize, fontSize: "m" })} />
      </Row>
      <Row label={<span className="settings-font-label"><span aria-hidden>&lt;/&gt;</span>{t("appearance.codeFontFamily")}</span>}>
        <AppearanceInput label={t("appearance.codeFontFamily")} value={palette.codeFontFamily}
          placeholder={t("appearance.systemFont")} parse={parseFontFamily} error={t("appearance.invalidFont")}
          onChange={(codeFontFamily) => updatePalette({ codeFontFamily })} />
        <SizeSetting label={t("appearance.codeFontSize")} value={prefs.codeFontSize ?? 13}
          custom={prefs.codeFontSize !== null} onChange={(codeFontSize) => updatePrefs({ codeFontSize })} />
      </Row>
    </Card>
  );
  const swatches = (
    <Row label={t("appearance.accent")} desc={t("appearance.accentDesc")}>
      <div className="settings-swatches">
        {ACCENTS.map(({ id, color }) => {
          const active = !palette.accentColor && palette.accent === id;
          return <button type="button" key={id} aria-pressed={active}
            title={t(`appearance.accent.${id}`)} aria-label={t(`appearance.accent.${id}`)}
            style={{
              background: dark && id === "ink" ? "#f3f4f7" : !dark && id === "coral" ? "#e85435" : color,
              color: dark && id === "ink" ? "#0c0d10" : "#ffffff"
            }}
            onClick={() => updatePalette({ accent: id, accentColor: "" })}>
            {active && <Check size={15} strokeWidth={2.5} aria-hidden />}
          </button>;
        })}
        {!advanced && <button type="button" aria-label={t("appearance.customAccent")} title={t("appearance.customAccent")}
          aria-pressed={Boolean(palette.accentColor)} onClick={() => showColors(true)}>
          <Pipette size={15} aria-hidden />
        </button>}
      </div>
    </Row>
  );
  const customize = <button type="button" className="settings-link" ref={backRef} onClick={() => showColors(!advanced)}>
    {t(advanced ? "appearance.back" : "appearance.customize")}<ChevronRight size={15} aria-hidden />
  </button>;
  const translucent = (
    <Row label={t("appearance.translucentSidebar")} desc={t("appearance.translucentDesc")}>
      <Switch label={t("appearance.translucentSidebar")} checked={palette.sidebarTranslucent}
        onChange={(sidebarTranslucent) => updatePalette({ sidebarTranslucent })} />
    </Row>
  );

  return (
    <div>
      <SectionDescription desc={t("appearance.desc")} />
      {advanced ? <>
        <div className="settings-tabs" role="group" aria-label={t("appearance.palette")}>
          {(["light", "dark"] as const).map(id =>
            <button key={id} type="button" data-state={mode === id ? "active" : "inactive"}
              aria-pressed={mode === id} onClick={() => setEditingMode(id)}>{t(`appearance.theme.${id}`)}</button>)}
        </div>
        <Card key={mode} title={t("appearance.customize")} right={customize}>
          {swatches}
          <ColorSetting label={t("appearance.customAccent")} value={palette.accentColor} fallback={accent}
            onChange={(accentColor) => updatePalette({ accentColor })} />
          <ColorSetting label={t("appearance.background")} value={palette.background} fallback={dark ? "#15181f" : "#ffffff"}
            background onChange={(background) => updatePalette({ background })} />
          <ColorSetting label={t("appearance.foreground")} value={palette.foreground} fallback={dark ? "#f3f4f7" : "#16181d"}
            onChange={(foreground) => updatePalette({ foreground })} />
          <ColorSetting label={t("appearance.sidebarBackground")} value={palette.sidebarBackground} fallback={dark ? "#111318" : "#f8f8f5"}
            background onChange={(sidebarBackground) => updatePalette({ sidebarBackground })} />
          <Row label={t("appearance.themeContrast")}>
            <input type="range" aria-label={t("appearance.themeContrast")} min={0} max={100}
              className="w-28 accent-accent" value={palette.themeContrast ?? 50}
              onChange={(event) => updatePalette({ themeContrast: event.currentTarget.valueAsNumber })} />
            <output className="w-10 text-right text-xs tabular-nums text-fg-muted">{palette.themeContrast ?? 50}</output>
            {palette.themeContrast != null && <Button onClick={() => updatePalette({ themeContrast: null })}>{t("common.reset")}</Button>}
          </Row>
          {translucent}
        </Card>
        <Card title={t("appearance.interaction")}>
          <Row label={t("appearance.pointerCursors")}>
            <Switch label={t("appearance.pointerCursors")} checked={prefs.pointerCursors}
              onChange={(pointerCursors) => updatePrefs({ pointerCursors })} />
          </Row>
          <Row label={t("appearance.reduceMotion")}>
            <Switch label={t("appearance.reduceMotion")} checked={prefs.reduceMotion}
              onChange={reduceMotion => updatePrefs({ reduceMotion })} />
          </Row>
          <Row label={t("appearance.copy")}>
            <Button onClick={() => void copyTheme()}><Clipboard size={14} />{t("appearance.copy")}</Button>
          </Row>
          {message && <Note tone={message.tone}>{message.text}</Note>}
        </Card>
        {typography}
        <Card title={t("appearance.preview")}>
          <div className="mt-3 flex flex-wrap items-center gap-4 rounded-lg px-3.5 py-3" style={{
            background: palette.sidebarBackground || (dark ? "#111318" : "#f8f8f5"),
            color: palette.foreground || (dark ? "#f3f4f7" : "#16181d"),
            fontFamily: palette.uiFontFamily || undefined
          }}>
            <span className="font-medium">Ocira</span>
            <code className="rounded-md px-2 py-1 font-code" style={{
              background: palette.background || (dark ? "#15181f" : "#ffffff"),
              fontFamily: palette.codeFontFamily || undefined
            }}>git status</code>
            <span aria-label={t("appearance.accent")} className="ml-auto size-4 rounded-full" style={{ background: accent }} />
          </div>
        </Card>
      </> : <>
        <Card title={t("appearance.theme")} plain right={customize}>
          <div className="settings-themes" role="group" aria-label={t("appearance.theme")}>
            {(["light", "dark", "system"] as const).map(theme => {
              const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
              const selected = prefs.theme === theme;
              return <button key={theme} type="button" data-preview={theme} aria-pressed={selected}
                onClick={() => { setEditingMode(null); updatePrefs({ theme }); }}>
                <ThemePreview theme={theme} />
                <span><Icon size={17} aria-hidden />{t(`appearance.theme.${theme}`)}
                  <i aria-hidden>{selected && <Check size={12} strokeWidth={3} />}</i>
                </span>
              </button>;
            })}
          </div>
          <div className="settings-panel">
            {swatches}
            {translucent}
          </div>
        </Card>
        {typography}
        <div className="flex flex-wrap items-center gap-2.5">
          <Button onClick={() => fileRef.current?.click()}><Download size={15} /> {t("appearance.import")}</Button>
          <Button onClick={exportTheme}><Upload size={15} /> {t("appearance.export")}</Button>
          <button type="button" className="settings-link ml-auto" onClick={() => {
            updatePrefs(themePreferences(DEFAULT_PREFS)); setMessage(null); setEditingMode(null);
          }}><RotateCcw size={15} />{t("appearance.reset")}</button>
          <input ref={fileRef} type="file" accept="application/json,.json" hidden
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              if (file) void importTheme(file);
              event.currentTarget.value = "";
            }} />
        </div>
        {message && <Note tone={message.tone}>{message.text}</Note>}
      </>}
    </div>
  );
}
