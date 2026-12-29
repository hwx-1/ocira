import { resolveEffectiveNetworkMode } from "./protected-subpaths.js";
import fs from "node:fs";
import path from "node:path";
import type { EngineSettings } from "@myagent/protocol-sdk";

export type LocalReviewRequest = {
  actionType: string;
  trustedDesktop: boolean;
  requiresHuman: boolean;
  externalOutput: boolean;
  target?: string;
  newTextBytes?: number;
  command?: string;
  confinedTerminal?: boolean;
};

/** Host eligibility gate for the upstream model reviewer; never consumes model prose, file content or a
 * caller-provided trust flag. Only the built-in file adapter supplies the
 * new-file proof, and the writer enforces exclusive creation after review. */
export function reviewLocalApproval(settings: EngineSettings, request: LocalReviewRequest): boolean {
  if (settings.approval.reviewer !== "codex-guardian" || settings.approval.policy !== "by-risk" ||
      settings.sandbox.mode !== "workspace-write" || !request.trustedDesktop || request.requiresHuman ||
      request.externalOutput) return false;
  if (request.actionType === "pty.execCommand") {
    return resolveEffectiveNetworkMode(settings.sandbox) === "off" && request.confinedTerminal === true && isGuardianInspectionCommand(request.command);
  }
  if (request.actionType !== "fs.writeFile") return false;
  const file = request.target?.split(path.sep).join("/");
  if (!file || file.length > 240 || !/^docs\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:md|txt)$/i.test(file)) return false;
  const bytes = request.newTextBytes;
  return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 16_384;
}

/** Only absolute system binaries and literal, project-relative file arguments.
 * No shell composition, rc scripts, globbing, option overrides or credential paths. */
export function isGuardianInspectionCommand(command?: string, workspaceRoot?: string): boolean {
  if (!command || command.length > 240 || /[\r\n]/u.test(command)) return false;
  const match = /^\/usr\/bin\/(?:wc -l |stat )(-- )?([a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.[a-zA-Z0-9_-]+)$/u.exec(command);
  if (!match) return false;
  const relative = match[2];
  if (!/\.(?:md|txt|ts|tsx|js|jsx|css|html|py|rs)$/u.test(relative) || relative.startsWith("-")) return false;
  if (!workspaceRoot) return true;
  try {
    const root = fs.realpathSync(workspaceRoot);
    const target = path.join(root, relative);
    const stat = fs.lstatSync(target);
    return fs.realpathSync(target) === target && stat.isFile() && stat.nlink === 1 && stat.size <= 2_097_152;
  } catch { return false; }
}
