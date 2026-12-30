import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Clipboard, KeyRound, Monitor } from "lucide-react";
import { figmaConnectionKind, MAINSTREAM_MCP_BY_ID, type McpAuthStatusView, type UserMcpConnectResult } from "@myagent/protocol-sdk";
import { useI18n } from "../../../lib/i18n";
import { McpBrandIcon } from "../../McpIcon";
import { Button, Segmented, TextInput } from "../primitives";
import { ExtensionDialog } from "./PluginShelf";
import type { Extension } from "./plugin-catalog";
import type { PluginRpcRequest } from "./plugin-actions";
import { mcpIssue } from "./mcp-present";

type FigmaService = Extract<Extension, { type: "user-mcp" }>;
type Page = "choose" | "remote" | "desktop";
type Credential = "bearerToken" | "clientId";
const remote = MAINSTREAM_MCP_BY_ID["figma-remote"];
const desktop = MAINSTREAM_MCP_BY_ID["figma-desktop"];

export function FigmaConnection({ item, configured, request, onClose, refresh, blocked }: {
  item: FigmaService; configured: ReadonlySet<string>; request: PluginRpcRequest;
  onClose: () => void; refresh: () => Promise<void>; blocked: boolean;
}) {
  const en = useI18n().lang === "en";
  const { record, runtime } = item;
  const source = figmaConnectionKind(record);
  const [step, setStep] = useState<Page>("choose");
  const [mode, setMode] = useState<Credential>("bearerToken");
  const [secret, setSecret] = useState("");
  const [auth, setAuth] = useState<McpAuthStatusView>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [connected, setConnected] = useState("");
  const issue = mcpIssue(runtime?.lastError, en, record);
  const failed = runtime?.state === "error";
  const isDesktop = step === "desktop";
  const isRemote = step === "remote";
  const saved = auth?.hasBearerToken || auth?.hasClientId || auth?.hasOAuthToken;
  const current = source === "figma-desktop" ? en ? "Figma Desktop · Read only" : "Figma 桌面端 · 只读"
    : en ? "Figma remote" : "Figma 远程服务";
  const subtitle = failed ? issue.title + (en ? ". Choose a connection method." : "，请选择连接方式。")
    : (en ? "Current configuration · " : "当前配置 · ") + current;
  const unavailable = (id: string) => source !== id && configured.has(id);
  const diagnostic = [current, source === "figma-desktop" ? desktop.url : remote.url,
    failed ? issue.detail : "", failed ? issue.hint : ""].filter(Boolean).join("\n");

  useEffect(() => {
    if (step !== "remote") return;
    let active = true;
    setAuth(undefined);
    void request("mcp.auth.status", { url: remote.url }).then(raw => {
      if (!active) return;
      const result = (raw as { status?: McpAuthStatusView })?.status;
      if (!result) throw new Error();
      setAuth(result);
    }).catch(() => {
      if (active) setError(en ? "Could not read the saved credential status. Go back and retry." : "无法读取凭证状态，请返回后重试。");
    });
    return () => { active = false; };
  }, [request, step, en]);

  const change = (next: Page) => {
    if (pending.current) return;
    setError(""); setSecret(""); setCopied(false); setMode("bearerToken"); setStep(next);
  };

  const connect = async (reuse = false) => {
    const target = isDesktop ? desktop : remote;
    if (!source || pending.current || blocked || unavailable(target.id) || (isRemote && !auth)) return;
    if (isRemote && !reuse && (!secret.trim() || /[\u0000-\u001f\u007f]/.test(secret))) {
      setError(en ? "Enter a valid value on a single line." : "请输入有效的单行凭证。");
      return;
    }
    pending.current = true;
    setBusy(true); setError("");
    let written = false;
    const previous = { previousUrl: record.url, previousUpdatedAt: record.updatedAt };
    try {
      if (isRemote && !reuse) {
        const response = await request("mcp.auth.save", {
          url: remote.url, replaceHttpAuth: true, figmaServerId: record.id,
          ...previous, previousAuthAt: auth?.updatedAt, [mode]: secret.trim()
        }) as { status?: McpAuthStatusView };
        if (!response?.status || !(mode === "bearerToken" ? response.status.hasBearerToken : response.status.hasClientId)) throw new Error();
        setAuth(response.status);
        written = true;
      }
      setSecret("");
      const result = await request("user.mcp.connect", {
        id: record.id, presetId: target.id, switchFigma: true, ...previous
      }) as UserMcpConnectResult;
      const count = result.count ?? result.tools?.length ?? 0;
      if (!result.connected || result.needsCredentials || count < 1 || result.server?.id !== record.id ||
          figmaConnectionKind(result.server) !== target.id) throw new Error();
      const canWrite = !isDesktop && result.tools?.includes("use_figma");
      setConnected((en ? target.name : target.nameZh) + (en ? " connected · " + count + " tools" : " 已连接 · " + count + " 个工具")
        + (canWrite ? en ? " · use_figma available" : " · 支持 use_figma" : isDesktop ? en ? " · Read only" : " · 只读" : ""));
    } catch (reason) {
      const message = mcpIssue(reason, en, target);
      const prefix = written ? en ? "Credential saved. " : "凭证已保存。" : "";
      setError(prefix + (isRemote && !reuse && !written && message.detail !== "Configuration changed"
        ? en ? "Could not save the credential. Check the value and try again." : "保存失败，请检查凭证后重试。"
        : message.hint) + (source !== target.id ? en ? " Connection method unchanged." : "连接方式未切换。" : ""));
    } finally {
      setSecret("");
      await refresh();
      setBusy(false); pending.current = false;
    }
  };

  const choice = (page: Page, title: string, text: string, icon: React.ReactNode, id: string) => {
    const duplicate = unavailable(id);
    return <button type="button" className="mcp-choice" onClick={() => change(page)} disabled={duplicate || blocked}>
      {icon}<span><strong>{title}</strong><small>{duplicate ? en ? "Already configured. Open the existing service." : "已单独配置，请在已配置列表中管理。" : text}</small></span>
      <ChevronRight size={16} />
    </button>;
  };
  const label = mode === "bearerToken" ? en ? "Access token" : "访问令牌" : "OAuth Client ID";
  return <ExtensionDialog name={failed ? en ? "Repair Figma connection" : "修复 Figma 连接" : en ? "Manage Figma connection" : "管理 Figma 连接"}
    icon={<McpBrandIcon brand="figma" size={44} />} subtitle={connected || subtitle} onClose={onClose} locked={busy}>
    <div className="mcp-repair" aria-busy={busy}>
      {connected ? <div role="status" className="mcp-result"><Check size={17}/>{en ? "Connection verified" : "连接测试通过"}</div>
        : step === "choose" ? <>
          {choice("remote", en ? "Set up remote credentials" : "配置远程凭证", en ? "Access token or registered OAuth Client ID." : "使用访问令牌或已注册的 OAuth Client ID。", <KeyRound size={21}/>, remote.id)}
          {choice("desktop", en ? "Connect Figma Desktop" : "连接 Figma 桌面端", en ? "Read selections and components without credentials." : "无需凭证，只能读取当前选区和组件。", <Monitor size={21}/>, desktop.id)}
          <details><summary><ChevronRight size={15}/>{en ? "Technical details" : "技术详情"}</summary>
            <pre>{diagnostic}</pre>
            <Button onClick={() => void navigator.clipboard.writeText(diagnostic).then(() => setCopied(true)).catch(() => setError(en ? "Copy failed. Select the text to copy it." : "复制失败，请选中文本手动复制。"))}>
              <Clipboard size={14}/>{copied ? en ? "Copied" : "已复制" : en ? "Copy details" : "复制详情"}
            </Button>
          </details>
        </> : isRemote ? <>
          <Segmented<Credential> label={en ? "Credential type" : "凭证类型"} value={mode} disabled={busy}
            options={[["bearerToken", en ? "Access token" : "访问令牌"], ["clientId", "OAuth Client ID"]]}
            onChange={next => { setSecret(""); setError(""); setMode(next); }}/>
          <label>{label}<TextInput key={mode} type="password" autoComplete="new-password" spellCheck={false}
            aria-label={label} disabled={busy || !auth} placeholder={en ? "Enter " + label : "输入" + label}
            value={secret} onChange={event => setSecret(event.target.value)}/></label>
          <p>{en ? "Stored locally. Saving replaces credentials for this endpoint, even if the connection test fails." :
            "凭证仅保存在本机。保存会替换该地址的原凭证，即使连接测试失败也会保留新凭证。"}</p>
          <code>{remote.url}</code>
          {saved && <Button disabled={busy || blocked || !!secret} onClick={() => void connect(true)}>{en ? "Test saved credentials" : "使用已保存的凭证连接"}</Button>}
        </> : <>
          <strong>{en ? "Enable the local MCP server in Figma Desktop." : "请先在 Figma 桌面端开启本地 MCP 服务。"}</strong>
          <code>{desktop.url}</code>
          <p>{en ? "This connection is read-only. The remote credential stays on this device and is never sent to the desktop server." :
            "桌面端仅支持读取，无法写入画布。远程凭证会保留在本机，不会发给桌面端。"}</p>
        </>}
      {!connected && (blocked || error) && <p role="alert">{blocked ? en ? "Connection disabled by current policy." : "当前策略已暂停 MCP 连接。" : error}</p>}
      {busy && <p role="status">{isDesktop ? en ? "Testing local server…" : "正在测试本地服务…" : en ? "Connecting… Complete sign-in if prompted." : "正在连接，如浏览器打开授权页，请完成登录。"}</p>}
      <footer>
        {connected || step === "choose" ? <Button onClick={onClose}>{connected || !failed ? en ? "Done" : "完成" : en ? "Later" : "稍后处理"}</Button>
          : <><Button disabled={busy} onClick={() => change("choose")}>{en ? "Back" : "返回"}</Button>
            <Button variant="primary" disabled={blocked || busy || (isRemote && (!secret.trim() || !auth))} busy={busy} onClick={() => void connect()}>
              {isDesktop ? en ? "Connect Desktop" : "连接桌面端" : en ? "Save and test" : "保存并测试连接"}
            </Button></>}
      </footer>
    </div>
  </ExtensionDialog>;
}
