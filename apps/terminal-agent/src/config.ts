import os from "node:os";
import path from "node:path";

/**
 * 终端 agent 的运行配置。
 * - OCIRA_HOME：凭证落盘目录（默认 ~/.myagent，与桌面端 / CLI 同源）
 * - OCIRA_CLOUD_URL：云网关（apps/cloud-relay）地址
 * - OCIRA_ACCESS_TOKEN：直接注入账号 accessToken（跳过本地会话文件，Orca 可用 agentDefaultEnv 注入）
 * - OCIRA_MODEL：默认模型 ID（也可 --model）
 */
export const agentHome = process.env.OCIRA_HOME || path.join(os.homedir(), ".myagent");
export const sessionFile = path.join(agentHome, "cloud-agent-session.json");
export const cloudUrl = (process.env.OCIRA_CLOUD_URL || "http://127.0.0.1:9600").replace(/\/$/, "");
export const envAccessToken = process.env.OCIRA_ACCESS_TOKEN?.trim() || "";
export const envModel = process.env.OCIRA_MODEL?.trim() || "";
export const agentVersion = "0.1.0";
export const deviceName = "终端 Agent";
