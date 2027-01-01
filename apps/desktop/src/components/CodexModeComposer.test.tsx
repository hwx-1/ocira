import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer, type ComposerProps } from "./Composer";
import { DocumentCards } from "./thread/DocumentCards";
import { setLanguage } from "../lib/i18n";

afterEach(() => {
  setLanguage("zh");
  vi.unstubAllGlobals();
});

describe("Codex-mode Composer & DocumentCards rendering", () => {
  const renderComposer = (props: Partial<ComposerProps> = {}) => renderToStaticMarkup(
      <Composer
        prediction={null}
        value=""
        onChange={vi.fn()}
        onSubmit={vi.fn()}
        submitting={false}
        disabled={false}
        placeholder="输入任务"
        workspace="/Users/dev/demo"
        onWorkspaceChange={vi.fn()}
        recentWorkspaces={["/Users/dev/demo"]}
        experts={[]}
        expertId=""
        onExpertChange={vi.fn()}
        models={[]}
        taskModels={[]}
        modelId=""
        onModelChange={vi.fn()}
        onManageModels={vi.fn()}
        mode="new"
        isolation="local"
        onIsolationChange={vi.fn()}
        artifactDeliveryMode="workspace"
        onArtifactDeliveryModeChange={vi.fn()}
        sandboxMode="workspace-write"
        approvalPolicy="workspace-auto"
        permissionSettingsReady={true}
        permissionSettingsBusy={false}
        onSandboxModeChange={vi.fn()}
        onApprovalPolicyChange={vi.fn()}
        onOpenApprovalSettings={vi.fn()}
        {...props}
      />
    );

  it("renders explicit Local / Worktree switcher and artifact delivery toggle directly on Composer", () => {
    const html = renderComposer();
    expect(html).toContain("data-isolation-switcher");
    expect(html).toContain("直连本地");
    expect(html).toContain("工作树");
    expect(html).toContain("data-artifact-delivery-toggle");
    expect(html).toContain("产物写项目");
  });

  it("enables model-free Git turns while retaining model and permission checks for other drafts", () => {
    const sendEnabled = (props: Partial<ComposerProps>) => {
      const button = renderComposer(props).match(/<button[^>]*class="oc-action-btn"[^>]*>/)?.[0];
      expect(button).toBeDefined();
      return !button!.includes("disabled");
    };
    const value = "提交推送到远端将所有修改";
    expect(sendEnabled({ value })).toBe(true);
    expect(sendEnabled({ value: "执行已审批计划 abc", mode: "followUp" })).toBe(true);
    expect(sendEnabled({ value: "为什么提交推送代码失败？" })).toBe(false);
    expect(sendEnabled({ value, workspace: "" })).toBe(false);
    expect(sendEnabled({ value, expertId: "custom" })).toBe(false);
    expect(sendEnabled({ value, permissionSettingsBusy: true })).toBe(false);
    expect(sendEnabled({ value, disabled: true })).toBe(false);
  });

  it("renders workspace-saved badge and external open button on workspace artifacts", () => {
    const html = renderToStaticMarkup(
      <DocumentCards
        files={[
          {
            id: "att_1",
            name: "architecture.md",
            mimeType: "text/markdown",
            size: 1024,
            kind: "artifact",
            workspacePath: "/Users/dev/demo/artifacts/architecture.md",
            relativePath: "artifacts/architecture.md",
            savedToWorkspace: true
          }
        ]}
      />
    );

    expect(html).toContain("已入项目");
    expect(html).toContain("artifacts/architecture.md");
    expect(html).toContain("外部打开 architecture.md");
  });
});
