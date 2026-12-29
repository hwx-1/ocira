import { Worker } from "node:worker_threads";
import { matchLines, type SearchPage } from "./search-worker.js";

/** One matcher per fallback search. Stream bounded pages to a worker only
 * when a query has regex syntax. Never run model-supplied regexes on the host
 * event loop. There is at most one outstanding page per search. */
export class SearchMatcher {
  private worker?: Worker;
  private error?: Error;
  private reject?: (error: unknown) => void;

  constructor(private readonly query: string) {}

  private start() {
    const source = import.meta.url.endsWith(".ts");
    const location = source ? "./search-worker.ts" : process.versions.bun ? "./sandbox/runtime/search-worker.js" : "./search-worker.js";
    const worker = new Worker(new URL(location, import.meta.url), {
      workerData: { kind: "ocira-workspace-regex", query: this.query },
      // The worker is a standalone file. Inheriting the host's stdin flags
      // or preloads can prevent startup. Only older source builds need tsx.
      ...(process.versions.bun ? {} : {
        execArgv: source && !process.features.typescript ? ["--import", import.meta.resolve("tsx")] : []
      }),
      resourceLimits: { maxOldGenerationSizeMb: 64 }
    });
    const failed = () => {
      this.error = new Error("正则搜索中断，请缩小检索范围或使用普通关键词");
      this.reject?.(this.error);
    };
    worker.once("error", failed);
    worker.once("exit", failed);
    this.worker = worker;
    return worker;
  }

  async scan(page: SearchPage, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!page.files.length) return [];
    if (!/[.*+?^$(){}|[\]\\]/.test(this.query)) {
      return matchLines(page, line => line.includes(this.query));
    }
    if (this.error) throw this.error;
    if (this.reject) throw new Error("上一页搜索尚未完成");
    const worker = this.worker ?? this.start();
    let onMessage!: (rows: string[]) => void;
    const reply = new Promise<string[]>((resolve, reject) => {
      this.reject = reject;
      onMessage = resolve;
      worker.once("message", onMessage);
    });
    const aborted = () => this.reject?.(signal?.reason);
    const timer = setTimeout(() => this.reject?.(new Error("正则搜索超时，请简化表达式")), 2000);
    signal?.addEventListener("abort", aborted, { once: true });
    try {
      worker.postMessage(page);
      return await reply;
    } finally {
      this.reject = undefined;
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      worker.removeListener("message", onMessage);
    }
  }

  async close() {
    if (this.worker) await this.worker.terminate();
  }
}
