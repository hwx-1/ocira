import fs from "node:fs";
import path from "node:path";
import { fileKey, fingerprint } from "../sandbox/file-version.js";
import type { FileDelivery } from "@myagent/protocol-sdk";
import type { FileAccess } from "../sandbox/fs-safe.js";
import { checkWriteTarget, preflightWriteScope, relativeName } from "../sandbox/write-scope.js";
import type { DeliveryContract } from "./contract.js";
import { decideFiles, fileMessage, isFileBlock, type FileIssue, type FileOperation } from "./decision.js";

export interface FileBaseline {
  root: string;
  outputs: string[];
  before: Array<string | null>;
  exact: boolean;
  issue?: FileIssue;
  /** Unresolved input hints, independent of output obligations and Git dependencies. */
  advisoryMissingInputs?: string[];
}

/** Capture after dependency checkout, before project hooks or executor activity. No grants are stored. */
export function captureFiles(cwd: string, contract: DeliveryContract | undefined, edit: boolean,
  access: (target?: string) => FileAccess, exact = false): FileBaseline | undefined {
  if (!edit && !contract) return;
  const baseline: FileBaseline = { root: cwd, outputs: contract?.outputs ?? [], before: [], exact };
  try {
    baseline.root = fs.realpathSync(cwd);
    // Inputs describe where to look. They confer no read access and never
    // assert a particular version. Pinned dependencies are verified at checkout.
    const missing = contract?.inputs.filter(input => {
      try {
        const candidate = path.join(baseline.root, relativeName(input, true));
        checkWriteTarget(baseline.root, candidate);
        return !fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile();
      } catch { return true; }
    });
    if (missing?.length) baseline.advisoryMissingInputs = missing;
    baseline.outputs = preflightWriteScope(baseline.root, baseline.outputs);
    const targets = baseline.outputs.length ? baseline.outputs : edit ? [undefined] : [];
    for (const name of targets) {
      const mode = access(name);
      if (mode === "read-only" || mode === "blocked") {
        return { ...baseline, issue: mode === "blocked" ? "policy_denied" : "read_only" };
      }
    }
    baseline.before = baseline.outputs.map(name => fingerprint(baseline.root, name));
    return baseline;
  } catch { return { ...baseline, issue: "out_of_scope" }; }
}

export function fileProblem(reason: FileIssue, required: number): FileDelivery {
  return { reason, required, missing: required, applied: 0, outcome: isFileBlock(reason) ? "blocked" : "failed" };
}

export function assertReady(baseline?: FileBaseline) {
  if (!baseline?.issue) return;
  throw new Error(fileMessage(fileProblem(baseline.issue, baseline.outputs.length)));
}

export function inputGuidance(baseline?: FileBaseline) {
  const hints = baseline?.advisoryMissingInputs;
  if (!hints?.length) return;
  return "【输入路径提示】未在当前项目根目录确认这些候选文件 " + JSON.stringify(hints) +
    "。请在授权范围内通过目录、搜索和上游交接定位真实资料。若关键信息确实缺失，请说明查找结果和缺少的内容。";
}

export function appliedVersions(operations: FileOperation[], baseline: FileBaseline) {
  const latest = new Map(operations.filter(op => op.state === "applied").map(op => [op.key, op.version]));
  const results = new Map<string, string>();
  for (const name of baseline.outputs) {
    const version = latest.get(fileKey(baseline.root, name));
    if (version) results.set(name, version);
  }
  return results;
}

export function evaluateFiles(operations: FileOperation[], baseline?: FileBaseline, expected: string[] = [],
  versions = baseline?.exact ? appliedVersions(operations, baseline) : undefined) {
  if (baseline?.issue) return fileProblem(baseline.issue, baseline.outputs.length);
  const outputs = baseline?.outputs ?? expected;
  const observed = outputs.map((name, index) => {
    if (!baseline || baseline.before[index] === undefined) return false;
    try {
      const result = fingerprint(baseline.root, name, true);
      if (versions && versions.get(name) !== result) return false;
      return result !== null && result !== baseline.before[index];
    } catch { return false; }
  });
  return decideFiles(operations, observed);
}
