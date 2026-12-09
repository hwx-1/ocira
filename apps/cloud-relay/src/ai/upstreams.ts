import fs from "node:fs";
import path from "node:path";
import {
  ModelCapabilitySchema,
  ModelPriceTierSchema,
  type ModelCapability,
  type ModelPriceTier
} from "@myagent/protocol-sdk";
import { z } from "zod";
import { relayConfig } from "../config.js";

const ChannelConnectionSchema = z.object({
  baseUrl: z.string().url(),
  upstreamModel: z.string().min(1),
  apiKey: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).optional()
});

const ChannelSchema = ChannelConnectionSchema.extend({
  id: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  maxConcurrent: z.number().int().positive().optional()
});

const ModelSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  capabilities: z.array(ModelCapabilitySchema).default([]),
  contextWindow: z.number().int().min(1024).max(10_000_000).default(128_000),
  priceTier: ModelPriceTierSchema.optional(),
  inputPer1k: z.number().finite().nonnegative().default(0),
  outputPer1k: z.number().finite().nonnegative().default(0),
  enabled: z.boolean().default(true)
});

const GatewayConfigSchema = z.object({
  models: z.array(z.union([
    ModelSchema.extend({ channels: z.array(ChannelSchema).min(1) }),
    ModelSchema.merge(ChannelConnectionSchema).transform(
      ({ baseUrl, upstreamModel, apiKey, apiKeyEnv, ...model }) => ({
        ...model,
        channels: [ChannelSchema.parse({ baseUrl, upstreamModel, apiKey, apiKeyEnv })]
      })
    )
  ])).default([])
});

export interface UpstreamChannel {
  id: string;
  baseUrl: string;
  upstreamModel: string;
  apiKey: string;
  enabled: boolean;
  account: { maxConcurrent: number; inFlight: number; retryAfter: number };
}

export interface UpstreamModel {
  id: string;
  displayName: string;
  capabilities: ModelCapability[];
  contextWindow: number;
  priceTier: ModelPriceTier;
  inputPer1k: number;
  outputPer1k: number;
  enabled: boolean;
  channels: UpstreamChannel[];
}

export function availableChannels(model: UpstreamModel, now = Date.now()): UpstreamChannel[] {
  return model.channels
    .filter((ch) => ch.enabled && ch.account.retryAfter <= now && ch.account.inFlight < ch.account.maxConcurrent)
    .sort((a, b) => a.account.inFlight - b.account.inFlight);
}

export function loadUpstreams(): UpstreamModel[] {
  const file = process.env.OFFICIAL_MODELS_CONFIG || path.join(relayConfig.homeDir, "official-models.json");
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = GatewayConfigSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    const ids = new Set<string>();
    const accounts = new Map<string, UpstreamChannel["account"]>();
    return parsed.models.map(({ channels, ...model }) => {
      if (ids.has(model.id)) throw new Error("模型 ID 重复");
      ids.add(model.id);
      return {
        ...model,
        priceTier: model.priceTier ?? (model.inputPer1k === 0 && model.outputPer1k === 0 ? "free" : "standard"),
        channels: channels.map((ch, index) => {
          const apiKey = (ch.apiKeyEnv ? process.env[ch.apiKeyEnv] : ch.apiKey)?.trim() ?? "";
          const accountKey = new URL(ch.baseUrl).origin + "\0" + apiKey;
          const account = accounts.get(accountKey) ?? { maxConcurrent: Infinity, inFlight: 0, retryAfter: 0 };
          account.maxConcurrent = Math.min(account.maxConcurrent, ch.maxConcurrent ?? Infinity);
          accounts.set(accountKey, account);
          return {
            id: ch.id ?? String(index + 1),
            baseUrl: ch.baseUrl.replace(/\/+$/, ""),
            upstreamModel: ch.upstreamModel,
            apiKey,
            enabled: ch.enabled && Boolean(apiKey),
            account
          };
        })
      };
    });
  } catch {
    console.error("[CloudRelay] 官方模型配置无效，请检查模型 ID、通道及费率");
    return [];
  }
}
