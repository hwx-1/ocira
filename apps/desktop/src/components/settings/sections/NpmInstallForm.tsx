import { ChoiceCheck } from "../../Controls";
import { parseNpmImport } from "@myagent/protocol-sdk/plugin-kernel";
import React, { useEffect, useRef, useState } from "react";
import { ChevronRight, Loader2 } from "lucide-react";
import { useI18n } from "../../../lib/i18n";
import { Button, Note, Select, TextInput } from "../primitives";
import { pluginCenterText as t } from "./plugin-center-i18n";
import { installNpmPlugin, installedRecord, type PluginRpcRequest } from "./plugin-actions";

interface Preview {
  name: string;
  version: string;
  integrity: string;
  registry: string;
  mcpArgs?: string[];
  bins: Array<{ name: string; entry: string }>;
}

export function NpmInstallForm({ busy, run, request, installed, preset, onError, containerRef }: {
  preset?: { name: string; version: string; registry: string; mcpArgs?: string[] };
  busy: boolean;
  run: (action: () => Promise<unknown>, success?: string) => Promise<void>;
  request: PluginRpcRequest;
  installed: (id: string, label: string) => void | Promise<void>;
  onError?: (message: string | null) => void;
  containerRef?: React.Ref<HTMLDivElement>;
}) {
  const en = useI18n().lang === "en";
  const [name, setName] = useState(preset?.name ?? "");
  const [version, setVersion] = useState(preset?.version ?? "");
  const [preview, setPreview] = useState<Preview>();
  const [bin, setBin] = useState("");
  const [confirmed, confirm] = useState(false);
  const [autoEnable, setAutoEnable] = useState(true);
  const [resolving, setResolving] = useState(Boolean(preset));
  const [localError, setLocalError] = useState<string | null>(null);
  const resolveToken = useRef(0);
  const requestRef = useRef(request);
  requestRef.current = request;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const presetName = preset?.name;
  const presetVersion = preset?.version ?? "";
  const presetRegistry = preset?.registry;
  const presetArgsKey = preset?.mcpArgs ? JSON.stringify(preset.mcpArgs) : "";

  function invalidate() {
    resolveToken.current++;
    setPreview(undefined);
    setBin("");
    confirm(false);
    setLocalError(null);
  }

  async function fetchPreview(rawName: string, rawVersion: string, registry?: string, presetArgs?: string[]) {
    const spec = parseNpmImport(rawName, rawVersion);
    const mcpArgs = presetArgs ?? spec.mcpArgs;
    const pkg = await requestRef.current("pluginV2.resolve", {
      registry, packageName: spec.packageName, version: spec.version ?? "latest"
    }) as Preview;
    if (pkg?.name !== spec.packageName || !pkg.version || !pkg.registry || !pkg.integrity || !Array.isArray(pkg.bins)) {
      throw new Error(t("plugins.install.npmRequirements"));
    }
    if (mcpArgs && !pkg.bins.length) throw new Error(t("plugins.install.noMcpBin"));
    const autoBin = pkg.bins.length === 1 ? pkg.bins[0].name : "";
    return { preview: { ...pkg, mcpArgs }, bin: autoBin };
  }

  useEffect(() => {
    if (!presetName) return;
    const token = ++resolveToken.current;
    const parsedArgs = presetArgsKey ? (JSON.parse(presetArgsKey) as string[]) : undefined;
    setPreview(undefined);
    setBin("");
    confirm(false);
    setLocalError(null);
    setResolving(true);
    onErrorRef.current?.(null);
    void fetchPreview(presetName, presetVersion, presetRegistry, parsedArgs).then(
      (result) => {
        if (resolveToken.current !== token) return;
        setPreview(result.preview);
        setBin(result.bin);
      },
      (err) => {
        if (resolveToken.current !== token) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (onErrorRef.current) onErrorRef.current(msg);
        else setLocalError(msg);
      }
    ).finally(() => {
      if (resolveToken.current === token) setResolving(false);
    });
    return () => { resolveToken.current++; };
  }, [presetName, presetVersion, presetRegistry, presetArgsKey]);

  const resolve = () => run(async () => {
    invalidate();
    onErrorRef.current?.(null);
    const parsedArgs = presetArgsKey ? (JSON.parse(presetArgsKey) as string[]) : undefined;
    const result = await fetchPreview(name, version, presetRegistry, parsedArgs);
    setPreview(result.preview);
    setBin(result.bin);
    return false;
  });

  const install = () => run(async () => {
    if (!preview || !confirmed || (preview.mcpArgs && !bin)) return false;
    const result = await installNpmPlugin({ packageName: preview.name, version: preview.version,
      registry: preview.registry, expectedIntegrity: preview.integrity, confirmed, mcpBin: bin || undefined,
      expectedEntry: preview.bins.find(b => b.name === bin)?.entry, mcpArgs: preview.mcpArgs,
      autoEnable }, requestRef.current);
    const record = installedRecord(result);
    await installed(record.id, record.name + "@" + record.version);
    invalidate();
    setName("");
    setVersion("");
  }, t("plugins.install.installed"));

  const disabled = busy || resolving;
  return <div ref={containerRef} className="grid gap-2 pt-3">
    {(!preset || (!preview && !resolving)) && <div className="flex flex-wrap items-center gap-2">
      {!preset && <><div className="min-w-0 flex-1 basis-56">
        <TextInput aria-label={t("plugins.install.npmName")} value={name} disabled={disabled}
          onChange={e => { invalidate(); setName(e.target.value); }} placeholder={t("plugins.install.npmInput")} />
      </div>
      <div className="w-32"><TextInput aria-label={t("plugins.install.version")} value={version} disabled={disabled}
        onChange={e => { invalidate(); setVersion(e.target.value); }} placeholder="latest" /></div></>}
      <Button disabled={disabled || !name.trim()} onClick={() => void resolve()}>{t("plugins.install.resolve")}</Button>
    </div>}
    {resolving && <div className="flex items-center gap-2 text-xs text-fg-muted">
      <Loader2 size={13} className="animate-spin" />
      <span>{t("plugins.install.resolving")}</span>
    </div>}
    {localError && <div role="alert"><Note tone="err">{localError}</Note></div>}
    {preview && <>
      <strong className="break-all select-text">{preview.name}@{preview.version}</strong>
      {preview.bins.length > 1 && <Select label={t("plugins.install.entry")} value={bin} disabled={disabled}
        onChange={value => { setBin(value); confirm(false); }}
        options={[["", t(preview.mcpArgs ? "plugins.install.chooseMcp" : "plugins.install.native")], ...preview.bins.map(({ name, entry }) =>
          [name, "MCP · " + name + " (" + entry + ")"] as [string, string])]} />}
      <details className="settings-fold text-xs">
        <summary><ChevronRight size={13} />{en ? "Technical details (registry, integrity, entry)" : "技术详情（镜像源、SHA-512 摘要与入口）"}</summary>
        <div className="mt-2 grid gap-1.5 text-[11px] text-fg-muted">
          <span className="break-all select-text">{preview.registry}</span>
          <code className="break-all select-text">{preview.integrity}</code>
          {bin && <code className="break-all select-text">node {preview.bins.find(b => b.name === bin)?.entry} {preview.mcpArgs?.join(" ")}</code>}
        </div>
      </details>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-1.5 text-[11px] text-fg-muted">
          <ChoiceCheck checked={confirmed} disabled={disabled} onChange={confirm} />{t("plugins.install.confirmSource")}
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-fg-muted">
          <ChoiceCheck checked={autoEnable} disabled={disabled} onChange={setAutoEnable} />
          {en ? "Auto-enable after install" : "安装后自动授权并启用"}
        </label>
        <Button variant="primary" disabled={disabled || !confirmed || Boolean(preview.mcpArgs && !bin)} onClick={() => void install()}>
          {autoEnable ? (en ? "Install & Enable" : "一键安装并启用") : t("plugins.install.npm")}
        </Button>
      </div>
    </>}
    <Note>{t("plugins.install.npmNote")}</Note>
  </div>;
}
