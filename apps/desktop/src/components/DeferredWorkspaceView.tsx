import { Component, Suspense, type ReactNode } from "react";
import { useI18n } from "../lib/i18n";

type BoundaryProps = { children: ReactNode; fallback: ReactNode };

class ViewBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** Keep lazy loading and failures local to the selected view, not the chat workspace. */
export function DeferredWorkspaceView({ children, onClose }: { children: ReactNode; onClose?: () => void }) {
  const { lang } = useI18n();
  const chinese = lang === "zh";
  const message = (text: string, failed = false) => (
    <div
      className={onClose ? "fixed inset-x-0 top-12 z-50 mx-auto w-fit rounded-xl bg-surface px-4 py-2 text-sm shadow-lg" : "flex h-full min-h-0 flex-1 items-center justify-center gap-3 text-sm text-fg-muted"}
      role={failed ? "alert" : "status"}
    >
      {text}
      {onClose && (
        <button className="ml-3 rounded px-2 py-1 hover:bg-hover" type="button" onClick={onClose}>
          {chinese ? "关闭" : "Close"}
        </button>
      )}
    </div>
  );

  return (
    <ViewBoundary fallback={message(chinese ? "无法加载此页面，对话不受影响。" : "This view couldn’t load. Chat is unaffected.", true)}>
      <Suspense fallback={message(chinese ? "正在加载…" : "Loading…")}>{children}</Suspense>
    </ViewBoundary>
  );
}
