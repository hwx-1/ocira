import type { GitChangesResult, GitFileChange, GitFileDiffResult, GitReviewRange, GitReviewTargets } from "@myagent/protocol-sdk";

export const REVIEW_LABEL = {
  working: "未提交", staged: "已暂存", unstaged: "未暂存", branch: "分支",
  commit: "已提交", turn: "上一轮", base: "任务基线"
} as const;

export function isLiveReview(scope: GitReviewRange["scope"]) {
  return scope === "working" || scope === "unstaged" || scope === "staged";
}

/** Prefer the upstream. A missing tracking branch must never silently compare a branch to itself. */
export function defaultComparison(targets: GitReviewTargets) {
  const others = targets.branches.filter(item => item.ref !== "refs/heads/" + targets.branch);
  return others.find(item => item.name === targets.upstream) ??
    others.find(item => item.name === "origin/main") ?? others.find(item => item.name === "main") ?? others[0];
}

export function pinnedReview(range: GitReviewRange, list: GitChangesResult): GitReviewRange {
  if (range.scope !== list.scope) throw Error("当前引擎不支持此变更范围，请更新本机引擎。");
  if (range.scope === "branch" && (!list.headRef || !list.baseRef) ||
      range.scope === "commit" && !list.headRef || range.scope === "turn" && !list.turnId) {
    throw Error("缺少比较版本，请刷新后重试。");
  }
  return { ...range, headRef: list.headRef ?? range.headRef, baseRef: list.baseRef ?? range.baseRef, turnId: list.turnId };
}

/** Share identical reads, bound in-flight work and discard obsolete queued files on a scope switch. */
export function createDiffReader(load: (path: string) => Promise<GitFileDiffResult>, concurrency = 2) {
  const pending = new Map<string, Promise<GitFileDiffResult>>();
  const cached = new Map<string, GitFileDiffResult>();
  const queue: Array<() => void> = [];
  const size = (data: GitFileDiffResult) => data.patch.length + data.oldText.length + data.newText.length;
  let active = 0, bytes = 0;
  let epoch = 0;
  function release() {
    active--;
    queue.shift()?.();
  }
  return {
    read(path: string) {
      const data = cached.get(path);
      if (data) return Promise.resolve(data);
      const existing = pending.get(path);
      if (existing) return existing;
      const request = epoch;
      const promise = new Promise<void>(resolve => {
        const start = () => { active++; resolve(); };
        if (active < concurrency) start();
        else queue.push(start);
      }).then(async () => {
        if (request !== epoch) throw Error("比较范围已改变");
        const result = await load(path);
        if (request !== epoch || result.path !== path) throw Error("文件已改变，请刷新");
        const cost = size(result);
        if (cost <= 2_000_000) {
          while (cached.size >= 32 || bytes + cost > 4_000_000) {
            const first = cached.values().next().value!;
            bytes -= size(first);
            cached.delete(first.path);
          }
          cached.set(path, result);
          bytes += cost;
        }
        return result;
      }).finally(() => {
        if (pending.get(path) === promise) pending.delete(path);
        release();
      });
      pending.set(path, promise);
      return promise;
    },
    reset() { epoch++; cached.clear(); pending.clear(); bytes = 0; }
  };
}

/** A checkmark applies to one revision of a path, including an equal-size replacement. */
export function keepReviewedFiles(viewed: Set<string>, previous: GitFileChange[], files: GitFileChange[]) {
  if (!viewed.size) return viewed;
  const versions = new Map(previous.map(f => [f.path, f.reviewVersion ?? JSON.stringify(f)]));
  const kept = files.filter(f => viewed.has(f.path) &&
    versions.get(f.path) === (f.reviewVersion ?? JSON.stringify(f))).map(f => f.path);
  return kept.length === viewed.size ? viewed : new Set(kept);
}

export function matchReviewFile(files: { path: string }[], raw: string) {
  const path = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  const exact = files.find(f => f.path === path);
  if (exact) return exact.path;
  const matches = files.filter(f => path.endsWith("/" + f.path) || f.path.endsWith("/" + path));
  return matches.length === 1 ? matches[0].path : undefined;
}
