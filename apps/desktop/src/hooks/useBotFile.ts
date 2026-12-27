import { useCallback, useEffect, useRef, useState } from "react";
import type { BotFileKind, BotFileView } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { getLanguage } from "../lib/i18n";

export function getBotFile(botId: string, file: BotFileKind) {
  return daemonRpc.request<BotFileView>("bot.files.get", { botId, file });
}

export function verifyBotFile(view: BotFileView, botId: string, file: BotFileKind, expected?: string) {
  if (view?.botId !== botId || view.file !== file || typeof view.content !== "string" ||
      (expected !== undefined && view.content !== expected)) {
    throw new Error(getLanguage() === "en" ? `Could not verify ${file}. Please retry.` : `${file} 回读校验失败，请重试`);
  }
  return view;
}

// persona is also used by named agents. Only show the role from the actual Bot file here.
export function botRoleSummary(content: string) {
  const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const body = lines.find(line => !line.startsWith("#"));
  const heading = lines.find(line => !/^#+\s*SOUL(?:\s|$)/i.test(line));
  return (body ?? heading?.replace(/^#+\s*/, "") ?? "").slice(0, 200);
}

type FileState = { botId: string; file: BotFileKind; view?: BotFileView; error?: string };

/** File changes do not change the SQLite profile timestamp. Keep drafts separate from live reads. */
export function useBotFile(botId: string | undefined, file: BotFileKind, read = getBotFile) {
  const [state, setState] = useState<FileState>();
  const version = useRef(0);
  const refresh = useCallback(async () => {
    if (!botId) return true;
    const request = ++version.current;
    try {
      const view = verifyBotFile(await read(botId, file), botId, file);
      if (request !== version.current) return false;
      setState({ botId, file, view });
      return true;
    } catch (err) {
      if (request === version.current) setState({ botId, file, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }, [botId, file, read]);

  useEffect(() => {
    if (!botId) {
      setState(undefined);
      return;
    }
    void refresh();
    const unsubscribe = daemonRpc.onEvent(event => {
      if (event.type === "bot.updated" && event.botId === botId) void refresh();
    });
    return () => { ++version.current; unsubscribe(); };
  }, [botId, refresh]);

  const current = state && state.botId === botId && state.file === file ? state : undefined;
  return {
    view: current?.view, error: current?.error, loading: Boolean(botId && !current), refresh,
    acceptSaved(view: BotFileView, content: string) {
      if (!botId) throw new Error("Bot 不存在");
      const saved = verifyBotFile(view, botId, file, content);
      ++version.current;
      setState({ botId, file, view: saved });
    }
  };
}
