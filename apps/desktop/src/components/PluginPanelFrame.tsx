import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";
import { daemonRpc } from "../lib/daemon-rpc";

export type PanelRpcRequest = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export interface PanelSession {
  html: string;
  nonce: string;
}

export interface PanelMessageEventLike {
  source: unknown;
  data: unknown;
}

export interface PanelWindowLike {
  postMessage(message: unknown, targetOrigin: string): void;
}

interface PanelBridgeContext {
  pluginId: string;
  nonce: string;
  getFrame: () => PanelWindowLike | null | undefined;
  request: PanelRpcRequest;
}

/** 仅转发当前 iframe、当前插件会话且 protocol/pluginId/nonce 全部匹配的消息。 */
export async function forwardPanelMessage(
  event: PanelMessageEventLike,
  context: PanelBridgeContext
): Promise<boolean> {
  const frame = context.getFrame();
  if (!frame || event.source !== frame) return false;
  const data = event.data as Record<string, unknown> | null;
  if (!data || data.protocol !== 1 || data.pluginId !== context.pluginId || data.nonce !== context.nonce) {
    return false;
  }
  // Daemon 再次校验 source/origin/nonce/requestId/方法白名单。
  try {
    const response = await context.request("pluginV2.panel.message", { pluginId: context.pluginId, message: data });
    if (response && typeof response === "object") frame.postMessage(response, "*");
  } catch (err) {
    frame.postMessage({
      type: "response", protocol: 1, nonce: context.nonce, pluginId: context.pluginId,
      requestId: data.requestId, error: err instanceof Error ? err.message : String(err)
    }, "*");
  }
  return true;
}

export function createPanelMessageListener(context: PanelBridgeContext) {
  return (event: MessageEvent) => {
    void forwardPanelMessage(event, context);
  };
}

export async function closePluginPanel(pluginId: string, request: PanelRpcRequest): Promise<void> {
  await request("pluginV2.panel.close", { pluginId });
}

/** 面板 effect 的会话生命周期；cleanup 即组件卸载/切换插件时执行的关闭逻辑。 */
export function startPanelSession(
  pluginId: string,
  request: PanelRpcRequest,
  onSession: (session: PanelSession) => void,
  onError: (message: string) => void
): () => void {
  let disposed = false;
  void request("pluginV2.panel.open", { pluginId })
    .then((result) => {
      if (!disposed) onSession(result as PanelSession);
    })
    .catch((err) => {
      if (!disposed) onError(err instanceof Error ? err.message : String(err));
    });
  return () => {
    disposed = true;
    void closePluginPanel(pluginId, request).catch(() => undefined);
  };
}

export function PluginPanelIframe({
  plugin,
  session,
  frameRef
}: {
  plugin: Pick<PluginRecordView, "id" | "name">;
  session: PanelSession;
  frameRef?: React.RefObject<HTMLIFrameElement | null>;
}) {
  return (
    <iframe
      ref={frameRef}
      title={plugin.name}
      sandbox="allow-scripts"
      srcDoc={session.html}
      key={session.nonce}
      onLoad={event => event.currentTarget.contentWindow?.postMessage({
        type: "init", protocol: 1, pluginId: plugin.id, nonce: session.nonce
      }, "*")}
      className="h-[420px] w-full rounded-lg border border-line bg-white"
      referrerPolicy="no-referrer"
    />
  );
}

/**
 * 第三方面板：sandbox 不含 allow-same-origin，iframe 无法读取父 DOM/Tauri/localStorage。
 * 父窗口只做消息转发；Daemon 会话绑定 iframe 的 MessageEvent.source 与 opaque origin。
 */
export function PluginPanelFrame({ plugin }: { plugin: PluginRecordView }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [session, setSession] = useState<{ html: string; nonce: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSession(null);
    setError(null);
    return startPanelSession(
      plugin.id,
      (method, params) => daemonRpc.request(method, params),
      setSession,
      (message) => setError(message)
    );
  }, [plugin.id, plugin.fingerprint]);

  useLayoutEffect(() => {
    if (!session) return;
    const onMessage = createPanelMessageListener({
      pluginId: plugin.id,
      nonce: session.nonce,
      getFrame: () => frameRef.current?.contentWindow,
      request: (method, params) => daemonRpc.request(method, params)
    });
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [plugin.id, session]);

  if (error) return <div className="rounded-lg border border-red/30 p-3 text-xs text-red">{error}</div>;
  if (!session) return <div className="p-3 text-xs text-fg-faint">正在建立隔离面板会话…</div>;
  return <PluginPanelIframe plugin={plugin} session={session} frameRef={frameRef} />;
}
