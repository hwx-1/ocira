"use client";

import { useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { CloudApiError, cloudApi, type CloudMemoryView } from "@/lib/cloud-api";
import { Button } from "@/components/ui/button";

export function CloudMemorySettings({ owner }: { owner: string }) {
  const [view, setView] = useState<CloudMemoryView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState<{ id?: string } | null>(null);
  const pending = useRef(false);

  async function refresh(action?: () => Promise<unknown>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setTarget(null);
    try {
      if (action) await action();
      const next = await cloudApi.memoryView(owner);
      if (typeof next.memoryRevision !== "string" || typeof next.memoryAutoGenerate !== "boolean"
          || typeof next.memoryEnabled !== "boolean" || !Array.isArray(next.memories)) {
        setView(null);
        setError("当前中继尚不支持独立记忆开关，请升级后刷新。");
        return;
      }
      setView(next);
    } catch (err) {
      // A delete may have committed even if its response or the reload failed.
      setView(null);
      setError(err instanceof CloudApiError && err.status === 409
        ? "另一台设备更改了记忆设置，请刷新后重试。"
        : "无法确认最新状态，请刷新后重试。");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function toggle(enabled: boolean, automatic: boolean) {
    if (!view) return;
    void refresh(() => cloudApi.updateMemory(owner, {
      memoryEnabled: enabled, memoryAutoGenerate: enabled && automatic, memoryRevision: view.memoryRevision
    }));
  }

  return (
    <div className="space-y-3 text-caption">
      <div className="flex items-center justify-between gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}>
          {busy ? "同步中…" : view || error ? "刷新" : "管理云端记忆"}
        </Button>
        {view && <span className="text-muted-foreground" aria-live="polite">已保存 {view.memories.length} 条</span>}
      </div>
      {error && <p role="alert" className="text-[color:var(--danger-fg)]">{error}</p>}
      {view && (
        <>
          <label className="flex min-h-11 cursor-pointer items-center justify-between gap-4">
            <span>使用云端记忆
              <span className="mt-1 block text-muted-foreground">在新回复中参考已有偏好。关闭会同时停用自动记忆，但不删除记录。</span>
            </span>
            <input type="checkbox" role="switch" className="h-5 w-5 shrink-0 accent-current"
              checked={view.memoryEnabled} disabled={busy || !!target} onChange={(e) => toggle(e.target.checked, false)} />
          </label>
          <label className="flex min-h-11 cursor-pointer items-center justify-between gap-4">
            <span>自动记忆
              <span className="mt-1 block text-muted-foreground">只从成功完成的纯文字云端对话识别你明确表达的长期偏好，例如“我偏好简短回答”。不会扫描历史。</span>
            </span>
            <input type="checkbox" role="switch" className="h-5 w-5 shrink-0 accent-current"
              checked={view.memoryAutoGenerate} disabled={busy || !!target || !view.memoryEnabled}
              onChange={(e) => toggle(true, e.target.checked)} />
          </label>
          {view.memories.length > 0 && (
            <>
              <ul aria-label="已保存的云端记忆" className="max-h-64 divide-y divide-border overflow-y-auto">
                {view.memories.map((item, index) => (
                  <li key={item.id} className="flex min-h-11 items-center justify-between gap-2">
                    <span className="min-w-0 break-words">{item.content}</span>
                    <Button size="icon" variant="ghost" disabled={busy || !!target}
                      aria-label={"删除第 " + (index + 1) + " 条记忆"} onClick={() => setTarget({id: item.id})}>
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
              {target ? (
                <div role="group" aria-label="确认删除" className="space-y-2">
                  <p role="alert" className="break-words">
                    {target.id ? "删除这条记忆？" + view.memories.find((item) => item.id === target.id)?.content : "清空全部云端记忆？"}
                    对话历史不受影响，删除后会保留防止相同内容被自动记回的指纹。
                  </p>
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => setTarget(null)}>取消</Button>
                    <Button size="sm" variant="destructive" disabled={busy}
                      onClick={() => void refresh(async () => target.id
                        ? await cloudApi.deleteMemory(owner, target.id)
                        : await cloudApi.clearMemories(owner))}>确认删除</Button>
                  </div>
                </div>
              ) : (
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setTarget({})}>清空记忆</Button>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
