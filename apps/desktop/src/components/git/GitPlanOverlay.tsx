import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { GitOperationPlan } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import { useDialogFocus } from "../../lib/dialog-focus";
import { GitSecondaryConfirmModal, type SecondaryConfirmConfig } from "./GitSecondaryConfirmModal";
import { GitCollabRpcError, isPushTarget, isMergeTarget, type GitCollabClient } from "./git-collab-model";
import "../../styles/git-plan.css";

export function GitPlanOverlay({ close, children }: { close: () => void; children: React.ReactNode }) {
  const ref = useDialogFocus({ onClose: close, initialFocus: "[data-plan-cancel]" });
  const content = <div className="oc-dialog-backdrop go-plan-overlay">
    <div ref={ref} role="dialog" aria-label="核对 Git 操作" aria-modal="true" className="oc-dialog-surface go-plan-modal">
      {children}
    </div>
  </div>;
  return typeof document === "undefined" ? content : createPortal(content, document.body);
}

export function approvalPrompt(plan: GitOperationPlan): SecondaryConfirmConfig | null {
  const t = plan.targets[0];
  if (!t || plan.targets.length !== 1) return null;
  if (isPushTarget(t) && plan.action === "push") return {
    tone: "warn", title: t.targetProtected ? "确认推送到受保护分支？" : "确认推送到远端？",
    description: "提交将离开本机。只推送以下分支，不会强制覆盖远端。",
    details: [plan.repo.name, t.localBranch + " → " + t.remote + "/" + t.remoteBranch,
      t.localSha.slice(0, 8) + " · " + t.commits.length + " 条提交",
      ...(t.createsRemoteBranch ? ["将新建远端分支"] : []), ...(t.setUpstream ? ["将设置上游跟踪"] : [])],
    acknowledgementLabel: "我已核对远端和目标分支", confirmLabel: "批准并推送"
  };
  if (isMergeTarget(t) && plan.action === "merge") return {
    tone: "warn", title: t.targetProtected ? "确认合入受保护分支？" : "确认本地合并？",
    description: "合并会修改目标分支。远程仓库保持不变。",
    details: [plan.repo.name, t.sourceBranch + " → " + t.targetBranch,
      t.sourceSha.slice(0, 8) + " → " + t.targetSha.slice(0, 8),
      ...(t.strategy === "temp-integration-branch" ? ["将使用临时集成分支"] : [])],
    acknowledgementLabel: "我已核对这次合并的范围", confirmLabel: "批准并合并"
  };
  return null;
}

type Approval = { config: SecondaryConfirmConfig; decide: (approved: boolean) => void };

/** Only an explicit choice in the foreground desktop prompt resumes the exact
 * request that produced the ticket. An out-of-band approval never auto-runs it. */
export function useGitApproval(active: boolean, client: GitCollabClient) {
  const [pending, setPending] = useState<Approval | null>(null);
  const live = useRef(false);
  const cancel = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    live.current = active;
    return () => { live.current = false; cancel.current?.(); };
  }, [active, client]);
  const request = useCallback(async (plan: GitOperationPlan, approvalId: string) => {
    const config = approvalPrompt(plan);
    const remaining = plan.expiresAt - Date.now();
    const accepted = config && live.current && remaining > 0 && await new Promise<boolean>(resolve => {
      let done = false;
      const decide = (approved: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        cancel.current = undefined;
        setPending(null);
        resolve(approved);
      };
      const timer = setTimeout(() => decide(false), remaining);
      cancel.current = () => decide(false);
      setPending({ config, decide });
    });
    if (!accepted || !live.current || plan.expiresAt <= Date.now()) {
      await client.cancelApproval({ approvalId }).catch(() => undefined);
      return false;
    }
    const result = await daemonRpc.request<{ resolved: boolean }>("approval.resolve", { approvalId, approved: true });
    if (!result.resolved || plan.expiresAt <= Date.now()) {
      throw new GitCollabRpcError({ code: "APPROVAL_EXPIRED", message: "确认已失效，请重新预览" });
    }
    return live.current;
  }, [client]);
  const prompt = pending && active && typeof document !== "undefined" ? createPortal(
    <GitSecondaryConfirmModal open config={pending.config} onCancel={() => pending.decide(false)} onConfirm={() => pending.decide(true)} />,
    document.body) : null;
  return { request, prompt };
}
