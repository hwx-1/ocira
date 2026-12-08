"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, Sparkles, X } from "lucide-react";
import type { ExpertConfig, ModelCapability, SystemToolName } from "@myagent/protocol-sdk";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";

interface ExpertCreatorModalProps {
  open: boolean;
  onClose: () => void;
  onSave: (expert: ExpertConfig) => Promise<void>;
}

const ALL_TOOLS: { id: SystemToolName; label: string; risk: "safe" | "write" }[] = [
  { id: "fs.readFile", label: "读取项目文件 (fs.readFile)", risk: "safe" },
  { id: "fs.searchCode", label: "全库代码搜索 (fs.searchCode)", risk: "safe" },
  { id: "git.status", label: "查看 Git 状态 (git.status)", risk: "safe" },
  { id: "git.diff", label: "查看 Git Diff (git.diff)", risk: "safe" },
  { id: "fs.writeFile", label: "修改/写入文件 (需审批)", risk: "write" },
  { id: "pty.execCommand", label: "执行终端命令 (高危需审批)", risk: "write" }
];

export function ExpertCreatorModal({ open, onClose, onSave }: ExpertCreatorModalProps) {
  const [name, setName] = useState("");
  const [id, setId] = useState("");
  const [description, setDescription] = useState("");
  const [tier, setTier] = useState<ModelCapability>("coding");
  const [selectedTools, setSelectedTools] = useState<SystemToolName[]>(["fs.readFile", "fs.searchCode"]);
  const [triggers, setTriggers] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // Esc 关闭 + 背景滚动锁定 + 打开时聚焦首个输入框
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const timer = setTimeout(() => nameInputRef.current?.focus(), 0);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      clearTimeout(timer);
    };
  }, [open, onClose]);

  if (!open) return null;

  const toggleTool = (t: SystemToolName) => {
    setSelectedTools((prev) => (prev.includes(t) ? prev.filter((item) => item !== t) : [...prev, t]));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !systemPrompt.trim() || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const finalId = id.trim() || `expert-${Date.now().toString(36)}`;
      await onSave({
        id: finalId,
        name: name.trim(),
        description: description.trim() || name.trim(),
        modelPreference: {
          tier,
          temperature: 0.2
        },
        allowedTools: selectedTools,
        routingTriggers: triggers
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean),
        systemPrompt: systemPrompt.trim()
      });
      setName("");
      setId("");
      setDescription("");
      setTier("coding");
      setSelectedTools(["fs.readFile", "fs.searchCode"]);
      setTriggers("");
      setSystemPrompt("");
      onClose();
    } catch (err) {
      setSaveError(
        err instanceof Error
          ? err.message
          : typeof err === "object" && err !== null && "message" in err
            ? String((err as { message: unknown }).message)
            : "保存失败，请检查桌面端 Daemon 连接后重试"
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form
        onSubmit={handleCreate}
        role="dialog"
        aria-modal="true"
        aria-label="创建自定义 AI 专家"
        className="w-full max-w-2xl bg-background border border-border rounded-2xl shadow-dialog overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-border bg-surface">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Sparkles className="h-4 w-4 text-foreground" />
            创建自定义 AI 专家 (写入本地 Markdown 配置)
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="text-muted-foreground hover:text-foreground p-1 rounded-md hover:bg-muted"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
          <div className="space-y-1.5">
            <label className="text-xs text-muted-foreground">专家名称 *</label>
            <Input
              ref={nameInputRef}
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：Rust 性能优化专家"
              className="bg-background border-border"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs text-muted-foreground">模型能力路由层级</label>
            <select
              value={tier}
              onChange={(e) => setTier(e.target.value as ModelCapability)}
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground"
            >
              <option value="reasoning">reasoning · 强推理架构模型 (Claude/R1)</option>
              <option value="coding">coding · 主力代码编写模型 (DeepSeek/Sonnet)</option>
              <option value="fast">fast · 极速检索/低成本模型 (Ollama/Flash)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs text-muted-foreground">职责简述 (供主控 DAG 调度器识别何时召唤)</label>
            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="例如：负责分析内存分配热点并重构异步并发代码"
              className="bg-background border-border"
            />
          </div>

          <div className="space-y-2">
            <label className="text-xs text-muted-foreground">工具权限白名单</label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {ALL_TOOLS.map((tool) => {
                const checked = selectedTools.includes(tool.id);
                return (
                  <button
                    key={tool.id}
                    type="button"
                    onClick={() => toggleTool(tool.id)}
                    className={`flex items-center justify-between px-3 py-2 rounded-lg border text-xs transition-all text-left ${
                      checked
                        ? "border-foreground bg-muted text-foreground"
                        : "border-border bg-background text-muted-foreground hover:border-border-strong"
                    }`}
                  >
                    <span>{tool.label}</span>
                    {tool.risk === "write" && (
                      <Badge variant="warning" className="text-[10px] px-1.5 py-0">
                        审批
                      </Badge>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs text-muted-foreground">路由触发关键词 (用逗号分隔)</label>
            <Input
              value={triggers}
              onChange={(e) => setTriggers(e.target.value)}
              placeholder="例如：性能优化, 内存泄漏, 重构异步"
              className="bg-background border-border"
            />
          </div>

          <div className="space-y-1.5">
            <label className="text-xs text-muted-foreground">专家系统提示词 (System Prompt) *</label>
            <textarea
              required
              rows={4}
              value={systemPrompt}
              onChange={(e) => setSystemPrompt(e.target.value)}
              placeholder="输入该专家的角色人设、编码规范与输出要求..."
              className="w-full rounded-lg border border-input bg-background p-3 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        </div>

        <div className="px-5 pt-3">
          {saveError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {saveError}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3 border-t border-border bg-surface">
          <Button type="button" variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" disabled={saving} className="gap-1.5">
            <Bot className="h-4 w-4" />
            {saving ? "保存并热加载中..." : "保存专家并立即生效"}
          </Button>
        </div>
      </form>
    </div>
  );
}
