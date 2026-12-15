import fs from "node:fs";
import path from "node:path";
import {
  ExplicitReasoningEffortSchema,
  type ExplicitReasoningEffort,
  ModelCapabilitySchema,
  ModelPriceTierSchema,
  OfficialModelProtocolSchema,
  type ModelCapability,
  type ModelPriceTier,
  type OfficialModelProtocol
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
  // Only advertise effort values that every channel for this logical model accepts.
  reasoningEfforts: z.array(ExplicitReasoningEffortSchema).optional(),
  contextWindow: z.number().int().min(1024).max(10_000_000).default(128_000),
  protocol: OfficialModelProtocolSchema.default("chat-completions"),
  priceTier: ModelPriceTierSchema.optional(),
  inputPer1k: z.number().finite().nonnegative().default(0),
  outputPer1k: z.number().finite().nonnegative().default(0),
  usdPerMillion: z.object({
    input: z.number().finite().positive(),
    output: z.number().finite().positive()
  }).optional(),
  enabled: z.boolean().default(true)
});

const GatewayConfigSchema = z.object({
  creditsPerUsd: z.number().finite().positive().optional(),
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
  retryAfter: number;
  /** A model permission failure is not a transient retry hint. */
  permissionDeniedUntil?: number;
  account: { maxConcurrent: number; inFlight: number; retryAfter: number };
}

export interface UpstreamModel {
  id: string;
  displayName: string;
  capabilities: ModelCapability[];
  reasoningEfforts?: ExplicitReasoningEffort[];
  contextWindow: number;
  protocol: OfficialModelProtocol;
  priceTier: ModelPriceTier;
  inputPer1k: number;
  outputPer1k: number;
  enabled: boolean;
  channels: UpstreamChannel[];
}

export function availableChannels(model: UpstreamModel, now = Date.now()): UpstreamChannel[] {
  return model.channels
    .filter((ch) => channelIsReady(ch, now) && ch.account.inFlight < ch.account.maxConcurrent)
    .sort((a, b) => a.account.inFlight - b.account.inFlight);
}

export function channelIsReady(channel: UpstreamChannel, now = Date.now()): boolean {
  return channel.enabled && channel.retryAfter <= now && channel.account.retryAfter <= now;
}

export function loadUpstreams(): UpstreamModel[] {
  const localFile = path.join(relayConfig.homeDir, "official-models.json");
  const bundledFile = new URL("../../official-models.fluxlane.json", import.meta.url);
  const file = process.env.OFFICIAL_MODELS_CONFIG || (fs.existsSync(localFile) ? localFile : bundledFile);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = GatewayConfigSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    const creditsPerUsd = Number(process.env.MYAGENT_CREDITS_PER_USD ?? parsed.creditsPerUsd);
    const ids = new Set<string>();
    const accounts = new Map<string, UpstreamChannel["account"]>();
    const models: UpstreamModel[] = [];
    let missingRate = false;
    for (const { channels, usdPerMillion, ...model } of parsed.models) {
      if (ids.has(model.id)) throw new Error("模型 ID 重复");
      ids.add(model.id);
      const inputPer1k = usdPerMillion ? (creditsPerUsd / 1000) * usdPerMillion.input : model.inputPer1k;
      const outputPer1k = usdPerMillion ? (creditsPerUsd / 1000) * usdPerMillion.output : model.outputPer1k;
      if (usdPerMillion && ![inputPer1k, outputPer1k].every((rate) => Number.isFinite(rate) && rate > 0)) {
        missingRate = true;
        continue;
      }
      models.push({
        ...model,
        inputPer1k,
        outputPer1k,
        priceTier: model.priceTier ?? (inputPer1k === 0 && outputPer1k === 0 ? "free" : "standard"),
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
            retryAfter: 0,
            account
          };
        })
      });
    }
    if (missingRate) {
      console.warn("[CloudRelay] 未加载美元计价的官方模型，请设置有效的 MYAGENT_CREDITS_PER_USD");
    }
    return models;
  } catch {
    console.error("[CloudRelay] 官方模型配置无效，请检查模型 ID、通道及费率");
    return [];
  }
}
