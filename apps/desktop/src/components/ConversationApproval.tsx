import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { ApprovalConversation } from "@myagent/protocol-sdk";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";

/** The local engine owns grants. Never replay an approval from renderer preferences. */
export function useConversationApproval(scope?: ApprovalConversation) {
  const [allowed, setAllowed] = useState<ApprovalConversation>();
  const kind = scope?.kind;
  const id = scope?.id;
  useEffect(() => {
    if (!kind || !id) return;
    let revision = 0;
    const read = (reset = false) => {
      const ticket = ++revision;
      if (reset) setAllowed(undefined);
      if (daemonRpc.getState() !== "open") return;
      void daemonRpc.request<{ allowed: boolean }>("approval.getConversation", { kind, id }).then(result => {
        if (revision === ticket) setAllowed(result?.allowed === true ? { kind, id } : undefined);
      }).catch(() => {
        if (revision === ticket) setAllowed(undefined);
      });
    };
    const offState = daemonRpc.onState(() => read(true));
    const offEvent = daemonRpc.onEvent(event => {
      if (event.type === "approval.conversationChanged") read();
      if (event.type === "cloud.changed") read(true);
    });
    read(true);
    return () => { revision++; offState(); offEvent(); };
  }, [kind, id]);
  return allowed && allowed.id === id && allowed.kind === kind ? allowed : undefined;
}

export function RestoreApprovals({ scope, onDone }: { scope: ApprovalConversation; onDone: () => void }) {
  const { lang } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const en = lang === "en";
  const revoke = async () => {
    setBusy(true);
    try {
      const result = await daemonRpc.request<{ allowed: boolean }>("approval.revokeConversation", scope);
      if (result?.allowed !== false) throw new Error();
      onDone();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  };
  return <>
    <button type="button" disabled={busy} onClick={() => void revoke()}
      className="oc-button flex min-h-8 w-full justify-start gap-2 px-2 text-left text-xs">
      <ShieldCheck size={14} className="shrink-0 text-amber" aria-hidden />
      <span className="mr-auto">{en ? "Restore approval prompts" : "恢复逐次审批"}</span>
      <span className="text-[11px] text-amber">{en ? "Always allow" : "始终允许"}</span>
    </button>
    {failed && <div role="alert" className="p-2 text-xs text-red">{en ? "Could not restore prompts. Try again." : "恢复失败，请重试。"}</div>}
  </>;
}
