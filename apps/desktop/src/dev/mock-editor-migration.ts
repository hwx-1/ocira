import type {
  EditorMigrationDeviceState, EditorMigrationItem as Item, EditorMigrationReceipt as Receipt,
  EditorMigrationReviewItem, EditorMigrationSourceRequest, ProjectConversationSnapshot,
} from "@myagent/protocol-sdk";

/** In-memory fixture for mock.html?migration=1 only. No filesystem or external app access. */
export function createMockEditorMigration(
  projects: { name: string; path: string; createdAt: number }[],
  archives: Map<string, ProjectConversationSnapshot[]>, cursor: () => number
) {
  const previews = new Map<string, Item[]>();
  const receipts = new Map<string, Receipt>();
  const review = new Map<string, EditorMigrationReviewItem>();
  return (method: string, params: Record<string, unknown>) => {
    const device = params.device as EditorMigrationDeviceState;
    const batch = receipts.get(String(params.batchId));
    if (method === "migration.preview") {
      const requests = params.sources as EditorMigrationSourceRequest[];
      const token = crypto.randomUUID();
      const items: Item[] = [];
      for (const choice of requests) {
        const { source } = choice;
        const base = { source, selected: false, status: "new" as const };
        const path = source === "codex" ? "/Users/dev/projects/agent-platform" : `/Users/dev/projects/${source === "vscode" ? "design-system" : "ocira-docs"}`;
        if (choice.preferences && source !== "codex") {
          const key = "codeFontSize", value = source === "vscode" ? 15 : 16;
          const conflict = requests.some(r => r.source !== source && r.preferences && r.source !== "codex") || device.explicit.includes(key);
          const status = device.values[key] === value ? "existing" : conflict ? "conflict" : "new";
          items.push({ source, id: source + key, title: "代码字号", kind: "preference", key, value, current: device.values[key], status, selected: status === "new" });
        }
        if (choice.projects) {
          const registered = projects.some(p => p.path === path);
          items.push({ source, kind: "project", id: source + ":project", key: path, title: path.split("/").at(-1)!,
            status: registered ? "existing" : "new", selected: !registered, projectPath: path });
        }
        if (choice.rules) items.push({ ...base, id: source + ":rule", title: "本地项目约定", kind: "rule", projectPath: path });
        if (choice.history) items.push({ ...base, id: source + ":history", title: "优化编辑器启动速度", kind: "history", projectPath: path });
      }
      previews.set(token, items);
      return { token, items, expiresAt: Date.now() + 600_000, sources: requests.map(({ source }) => ({ source, status: "ok", warnings: [] })) };
    }
    if (method === "migration.apply") {
      const batchId = String(params.token);
      const pool = previews.get(batchId);
      if (!pool) throw new Error("预览已过期");
      previews.delete(batchId);
      const rows = pool.filter(item => (params.ids as string[]).includes(item.id));
      const now = Date.now();
      const receipt: Receipt = { batchId, createdAt: now, added: rows.length, skipped: 0, failed: 0, undone: 0,
        projects: [], details: rows.map(item => ({ id: item.id, title: item.title, status: "added" })), deviceChanges: [] };
      for (const item of rows) {
        const { kind, key, value, title, source, projectPath } = item;
        const id = batchId + item.id;
        if (kind === "preference" && key && value != null) {
          receipt.deviceChanges!.push({ key, after: value, before: device.explicit.includes(key) ? device.values[key] : null });
          receipt.devicePending = true;
        } else if (kind === "project" && projectPath) {
          receipt.projects.push(projectPath);
          projects.push({ path: projectPath, name: title, createdAt: now });
        } else if (kind === "rule") {
          review.set(id, { id, title, source, kind, projectPath, text: "演示项目使用 <Example /> 组件。\n迁移后始终以纯文本保存。" });
        } else if (kind === "history" && projectPath) {
          archives.set(projectPath, [...(archives.get(projectPath) ?? []), {
            id, title, kind: "chat", cursor: cursor(), createdAt: now, updatedAt: now, importedAt: now, messageCount: 1,
            messages: [{ role: "user", createdAt: now, text: "如何缩短编辑器启动时间？" }]
          }]);
        }
      }
      receipts.set(batchId, receipt);
      return receipt;
    }
    if (method === "migration.receipts") return [...receipts.values()].reverse();
    if (method === "migration.review") return [...review.values()];
    if (method === "migration.dismiss") return { deleted: review.delete(String(params.id)) };
    if (!batch) throw new Error("未找到本机导入记录");
    if (method === "migration.undo" && !batch.undoneAt) {
      for (const detail of batch.details) {
        const id = batch.batchId + detail.id;
        review.delete(id);
        for (const [path, copies] of archives) archives.set(path, copies.filter(copy => copy.id !== id));
        detail.status = "undone";
      }
      for (const path of batch.projects) {
        const index = projects.findIndex(project => project.path === path && project.createdAt === batch.createdAt);
        if (index >= 0) projects.splice(index, 1);
      }
      batch.undoneAt = Date.now();
      batch.undone = batch.added;
      batch.added = 0;
      batch.deviceChanges = batch.deviceChanges?.map(change => ({ key: change.key, after: change.before, before: change.after }));
      batch.devicePending = !!batch.deviceChanges?.length;
    } else if (method === "migration.deviceResult") {
      batch.devicePending = false;
      batch.deviceConflicts = params.failedKeys as string[];
    }
    return batch;
  };
}
