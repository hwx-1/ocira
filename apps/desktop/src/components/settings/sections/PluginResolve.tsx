import React, { useEffect, useMemo, useRef, useState } from "react";
import { Box, Check, ChevronRight, FolderOpen, GitBranch, Loader2 } from "lucide-react";
import { parseSmartMcpInput } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../../lib/daemon-rpc";
import { useI18n } from "../../../lib/i18n";
import { ChoiceCheck, ChoiceField } from "../../Controls";
import { Button, TextInput } from "../primitives";
import { installedRecord, pluginRelease, type PluginRpcRequest } from "./plugin-actions";
import { NpmInstallForm } from "./NpmInstallForm";
import { SmartMcpImportBox } from "./SmartMcpImport";
import { pluginCenterText as t } from "./plugin-center-i18n";

export interface PluginInstallCandidate {
  id: string;
  name: string;
  version: string;
  description: string;
  sourceType: "npm" | "github" | "folder" | "zip" | "legacy-expert";
  sourceLabel: string;
  exactMatch?: boolean;
  publisher?: string;
  repositoryUrl?: string;
  npmUrl?: string;
  date?: string;
  packageName?: string;
  mcpArgs?: string[];
  registry?: string;
  integrity?: string;
  github?: {
    owner: string;
    repo: string;
    ref?: string;
    subpath?: string;
  };
  sourcePath?: string;
}

interface ResolveResult {
  input: string;
  detectedKind: "empty" | "local" | "github" | "npm" | "search";
  registry: string;
  candidates: PluginInstallCandidate[];
  hint?: string;
}

const REGISTRY_OPTIONS = [
  { label: "中国大陆镜像源", value: "https://registry.npmmirror.com" },
  { label: "npm 官方源", value: "https://registry.npmjs.org" }
] as const;

const INSTALL_EXAMPLES = [
  { label: "DSH 插件包名", value: "dsh-plugin-" },
  { label: "MCP 工具包", value: "@modelcontextprotocol/server-filesystem" },
  { label: "GitHub 仓库", value: "https://github.com/modelcontextprotocol/servers" },
  { label: "本地目录 / zip", value: "~/plugins/" }
] as const;

function candidateIcon(sourceType: PluginInstallCandidate["sourceType"]) {
  if (sourceType === "github") return <GitBranch size={14} className="text-violet-400" />;
  if (sourceType === "folder" || sourceType === "zip" || sourceType === "legacy-expert") {
    return <FolderOpen size={14} className="text-amber-400" />;
  }
  return <Box size={14} className="text-sky-400" />;
}


export function PluginResolve({ busy, run, request, installLegacy, installed }: {
  busy: boolean;
  run: (action: () => Promise<unknown>, success?: string) => Promise<void>;
  request: PluginRpcRequest;
  installLegacy: (source: string) => Promise<unknown>;
  installed: (id: string | undefined, label: string) => void;
}) {
  const en = useI18n().lang === "en";
  const [input, setInput] = useState("");
  const [registry, setRegistry] = useState<string>(REGISTRY_OPTIONS[1].value);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ query: string; candidates: PluginInstallCandidate[]; hint?: string; error?: string }>();
  const [selected, setSelected] = useState("");
  const [checked, setChecked] = useState(false);
  const token = useRef(0);
  const trimmed = input.trim();
  const smartMcp = useMemo(() => parseSmartMcpInput(trimmed), [trimmed]);
  const query = JSON.stringify([trimmed, registry, retry]);

  useEffect(() => {
    const revision = ++token.current;
    setChecked(false);
    setSelected("");
    setResult(undefined);
    if (!trimmed || smartMcp) return;
    const timer = setTimeout(() => {
      void daemonRpc.request<ResolveResult>("pluginV2.resolve", { input: trimmed, registry, limit: 8 })
        .then(response => {
          if (revision !== token.current) return;
          setResult({ query, candidates: response.candidates, hint: response.hint });
          setSelected(response.candidates[0]?.id ?? "");
        }).catch(err => {
          if (revision === token.current) setResult({ query, candidates: [], error: err instanceof Error ? err.message : String(err) });
        });
    }, 320);
    return () => { clearTimeout(timer); token.current++; };
  }, [trimmed, registry, query, smartMcp]);

  const match = result?.query === query ? result : undefined;
  const candidate = match?.candidates.find(c => c.id === selected);
  const review = (item: PluginInstallCandidate) => {
    if (item.id !== selected) setChecked(false);
    setSelected(item.id);
  };
  const install = () => run(async () => {
    if (busy || !candidate || !checked || match?.query !== query || candidate.sourceType === "npm") return false;
    if (candidate.sourceType === "legacy-expert" && candidate.sourcePath) {
      await installLegacy(candidate.sourcePath);
      installed(undefined, candidate.name);
      return;
    }
    const source = candidate.sourceType === "github" && candidate.github
      ? { sourceType: "github", ...candidate.github }
      : (candidate.sourceType === "folder" || candidate.sourceType === "zip") && candidate.sourcePath
        ? { sourceType: candidate.sourceType, sourcePath: candidate.sourcePath } : null;
    if (!source) throw new Error(en ? "Unsupported source." : "暂不支持该来源。");
    const record = installedRecord(await request("pluginV2.install", { ...source, confirmSource: true, confirmPermissions: true, autoEnable: true }));
    installed(record.id, record.name + " · " + pluginRelease(record));
  });
  return <div className="oc-extension-resolve">
    <div className="relative">
      <TextInput aria-label={en ? "Package, link or local path" : "插件包名、链接或路径"}
        placeholder={en ? "Name, GitHub URL or local path" : "包名、GitHub 地址或本地路径"}
        autoComplete="off" spellCheck={false} value={input} disabled={busy} onChange={e => setInput(e.target.value)}
        onKeyDown={e => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (trimmed && match) setRetry(value => value + 1);
          }
        }} />
      {trimmed && !smartMcp && !match && <Loader2 className="absolute top-3 right-3 animate-spin text-fg-muted" size={15} />}
    </div>
    {smartMcp && (
      <div className="mt-3">
        <SmartMcpImportBox
          initialValue={trimmed}
          request={request}
          busy={busy}
          onImported={(servers) => {
            setInput("");
            if (servers[0]) installed(undefined, servers[0].name);
          }}
        />
      </div>
    )}
    <div className="mt-2 flex flex-wrap items-start justify-between gap-1">
      <details className="settings-fold">
        <summary><ChevronRight size={14} />{en ? "Examples" : "输入示例"}</summary>
        {INSTALL_EXAMPLES.map((item, index) => <button key={item.value} className="block max-w-full rounded-lg px-2 py-1.5 text-left text-xs hover:bg-hover"
          type="button" disabled={busy} onClick={() => setInput(item.value)}>
          {en ? ["DSH", "MCP", "GitHub", "Folder or zip"][index] : item.label}
          <span className="ml-2 break-all font-code text-fg-muted">{item.value}</span>
        </button>)}
      </details>
      <ChoiceField aria-label={en ? "Registry" : "安装源"} disabled={busy} value={registry} onChange={setRegistry}
        options={REGISTRY_OPTIONS.map((opt, i) => [opt.value, en ? ["Mainland China mirror", "npm registry"][i] : opt.label])} />
    </div>
    {match?.error && <p role="alert" className="my-2 text-xs text-red">{match.error}</p>}
    {match && !match.error && !match.candidates.length &&
      <p role="status" className="mt-3 text-xs text-fg-muted">{match.hint || (en ? "No results." : "没有找到匹配的插件。")}</p>}
    {match?.candidates.map(item => <button className="oc-resolved-plugin" key={item.id} type="button" aria-pressed={item.id === selected}
      disabled={busy} onClick={() => review(item)}>
      {candidateIcon(item.sourceType)}
      <span className="min-w-0 flex-1">
        <strong className="block truncate">{item.name} <small>{item.version} · {item.sourceLabel}</small></strong>
        <span className="block truncate text-xs text-fg-muted">{item.description}</span>
      </span>
      {item.id === selected && <Check size={15} />}
    </button>)}
    {candidate && <div className="mt-4">
      <p className="mb-2 select-text break-all font-code text-xs text-fg-muted">
        {candidate.sourcePath || candidate.repositoryUrl || candidate.npmUrl || candidate.sourceLabel}
        {candidate.github && " · " + [candidate.github.owner, candidate.github.repo, candidate.github.ref, candidate.github.subpath].filter(Boolean).join("/")}
      </p>
      {candidate.sourceType === "npm" ?
        <NpmInstallForm key={query + candidate.id}
          preset={{ name: candidate.packageName ?? candidate.name, version: candidate.version,
            registry: candidate.registry ?? registry, mcpArgs: candidate.mcpArgs }}
          busy={busy} request={request} installed={installed} run={run} />
        : <>
          <label className="flex items-center gap-2 text-xs">
            <ChoiceCheck disabled={busy} checked={checked} onChange={setChecked} />{t("plugins.install.confirmSource")}
          </label>
          <div className="mt-4 flex justify-end">
            <Button variant="primary" disabled={busy || !checked} onClick={() => void install()}>
              {en ? "Install" : "安装"} {candidate.name}
            </Button>
          </div>
        </>}
    </div>}
  </div>;
}
