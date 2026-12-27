import React, { useState } from "react";
import { Button, Note, Select, TextInput } from "../primitives";
import { pluginCenterText as t } from "./plugin-center-i18n";
import { installNpmPlugin, installedRecord, type PluginRpcRequest } from "./plugin-actions";

interface Preview {
  name: string;
  version: string;
  integrity: string;
  bins: Array<{ name: string; entry: string }>;
}

export function NpmInstallForm({ busy, run, request, installed, preset }: {
  preset?: { name: string; version: string; registry: string };
  busy: boolean;
  run: (action: () => Promise<unknown>, success?: string) => Promise<void>;
  request: PluginRpcRequest;
  installed: (id: string, label: string) => void | Promise<void>;
}) {
  const [name, setName] = useState(preset?.name ?? "");
  const [version, setVersion] = useState(preset?.version ?? "");
  const [preview, setPreview] = useState<Preview>();
  const [bin, setBin] = useState("");
  const [confirmed, confirm] = useState(false);
  function invalidate() {
    setPreview(undefined);
    setBin("");
    confirm(false);
  }
  const resolve = () => run(async () => {
    invalidate();
    const pkg = await request("pluginV2.resolve", { registry: preset?.registry, packageName: name.trim(), version: version.trim() || "latest" }) as Preview;
    if (pkg?.name !== name.trim() || !pkg.version || !pkg.integrity || !Array.isArray(pkg.bins)) {
      throw new Error(t("plugins.install.npmRequirements"));
    }
    setPreview(pkg);
    if (pkg.bins.length === 1 && /mcp/i.test(pkg.name + " " + pkg.bins[0].name)) setBin(pkg.bins[0].name);
    return false;
  });
  const install = () => run(async () => {
    if (!preview || !confirmed) return false;
    const result = await installNpmPlugin({ packageName: preview.name, version: preview.version,
      registry: preset?.registry, expectedIntegrity: preview.integrity, confirmed, mcpBin: bin || undefined }, request);
    const record = installedRecord(result);
    await installed(record.id, record.name + "@" + record.version);
    invalidate();
    setName("");
    setVersion("");
  }, t("plugins.install.installed"));
  return <div className="grid gap-2 border-t border-edge pt-3">
    <div className="flex flex-wrap items-center gap-2">
      {!preset && <><div className="min-w-0 flex-1 basis-56">
        <TextInput aria-label={t("plugins.install.npmName")} value={name} disabled={busy}
          onChange={e => { invalidate(); setName(e.target.value); }} placeholder={t("plugins.install.npmName")} />
      </div>
      <div className="w-32"><TextInput aria-label={t("plugins.install.version")} value={version} disabled={busy}
        onChange={e => { invalidate(); setVersion(e.target.value); }} placeholder="latest" /></div></>}
      <Button disabled={busy || !name.trim()} onClick={() => void resolve()}>{t("plugins.install.resolve")}</Button>
    </div>
    {preview && <>
      <strong className="break-all select-text">{preview.name}@{preview.version}</strong>
      <code className="break-all select-text text-fg-muted">{preview.integrity}</code>
      {!!preview.bins.length && <Select label={t("plugins.install.entry")} value={bin} disabled={busy}
        onChange={value => { setBin(value); confirm(false); }}
        options={[["", t("plugins.install.native")], ...preview.bins.map(({ name, entry }) =>
          [name, "MCP · " + name + " (" + entry + ")"] as [string, string])]} />}
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-fg-muted">
          <input type="checkbox" checked={confirmed} disabled={busy}
            onChange={e => confirm(e.target.checked)} />{t("plugins.install.confirmSource")}
        </label>
        <Button disabled={busy || !confirmed} onClick={() => void install()}>{t("plugins.install.npm")}</Button>
      </div>
    </>}
    <Note>{t("plugins.install.npmNote")}</Note>
  </div>;
}
