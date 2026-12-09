"use client";

import { X } from "lucide-react";
import { AuthPanel } from "@/components/AuthPanel";
import { saveCloudSession } from "@/lib/cloud-session";
import { Card, CardContent } from "@/components/ui/card";

interface AuthDialogProps {
  open: boolean;
  onClose: () => void;
}

/** 工作台内登录弹窗：访客可以先浏览与输入，真正开始对话 / 派发任务时才弹出。 */
export function AuthDialog({ open, onClose }: AuthDialogProps) {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
      role="dialog"
      aria-modal="true"
      aria-label="登录或注册"
    >
      <div className="absolute inset-0" onClick={onClose} aria-hidden="true" />
      <Card className="relative max-h-[90vh] w-full max-w-sm overflow-y-auto">
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭登录弹窗"
          className="absolute right-3 top-3 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
        <CardContent className="p-6">
          <AuthPanel
            title="登录后开始"
            subtitle="登录即可开始对话、派发任务与远程审批"
            onSuccess={(session) => {
              saveCloudSession(session);
              onClose();
            }}
          />
        </CardContent>
      </Card>
    </div>
  );
}
