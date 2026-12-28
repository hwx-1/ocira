import { parseNpmImport } from "@myagent/protocol-sdk/plugin-kernel";
import React, { useState } from "react";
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

export function NpmInstallForm({ busy, run, request, installed, preset }: {
  preset?: { name: string; version: string; registry: string; mcpArgs?: string[] };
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
    const spec = parseNpmImport(name, version);
    const mcpArgs = preset?.mcpArgs ?? spec.mcpArgs;
    const pkg = await request("pluginV2.resolve", {
      registry: preset?.registry, packageName: spec.packageName, version: spec.version ?? "latest"
    }) as Preview;
    if (pkg?.name !== spec.packageName || !pkg.version || !pkg.registry || !pkg.integrity || !Array.isArray(pkg.bins)) {
      throw new Error(t("plugins.install.npmRequirements"));
    }
    if (mcpArgs && !pkg.bins.length) throw new Error(t("plugins.install.noMcpBin"));
    setPreview({ ...pkg, mcpArgs });
    if (pkg.bins.length === 1 && (mcpArgs || /mcp|modelcontextprotocol/i.test(pkg.name + " " + pkg.bins[0].name))) {
      setBin(pkg.bins[0].name);
    }
    return false;
  });
  const install = () => run(async () => {
    if (!preview || !confirmed || (preview.mcpArgs && !bin)) return false;
    const result = await installNpmPlugin({ packageName: preview.name, version: preview.version,
      registry: preview.registry, expectedIntegrity: preview.integrity, confirmed, mcpBin: bin || undefined,
      expectedEntry: preview.bins.find(b => b.name === bin)?.entry, mcpArgs: preview.mcpArgs }, request);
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
          onChange={e => { invalidate(); setName(e.target.value); }} placeholder={t("plugins.install.npmInput")} />
      </div>
      <div className="w-32"><TextInput aria-label={t("plugins.install.version")} value={version} disabled={busy}
        onChange={e => { invalidate(); setVersion(e.target.value); }} placeholder="latest" /></div></>}
      <Button disabled={busy || !name.trim()} onClick={() => void resolve()}>{t("plugins.install.resolve")}</Button>
    </div>
    {preview && <>
      <strong className="break-all select-text">{preview.name}@{preview.version}</strong>
      <span className="break-all select-text text-fg-muted">{preview.registry}</span>
      <code className="break-all select-text text-fg-muted">{preview.integrity}</code>
      {!!preview.bins.length && <Select label={t("plugins.install.entry")} value={bin} disabled={busy}
        onChange={value => { setBin(value); confirm(false); }}
        options={[["", t(preview.mcpArgs ? "plugins.install.chooseMcp" : "plugins.install.native")], ...preview.bins.map(({ name, entry }) =>
          [name, "MCP · " + name + " (" + entry + ")"] as [string, string])]} />}
      {bin && <code className="break-all select-text">node {preview.bins.find(b => b.name === bin)?.entry} {preview.mcpArgs?.join(" ")}</code>}
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-[11px] text-fg-muted">
          <input type="checkbox" checked={confirmed} disabled={busy}
            onChange={e => confirm(e.target.checked)} />{t("plugins.install.confirmSource")}
        </label>
        <Button disabled={busy || !confirmed || Boolean(preview.mcpArgs && !bin)} onClick={() => void install()}>{t("plugins.install.npm")}</Button>
      </div>
    </>}
    <Note>{t("plugins.install.npmNote")}</Note>
  </div>;
}
