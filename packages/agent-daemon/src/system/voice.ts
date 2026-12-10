import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "./settings.js";

/**
 * 语音输入（设置页「语音」）：把桌面端录下的音频转成文字。
 * 识别通道按顺序取：
 * 1. 设置里指定的本机 whisper 可执行文件（离线，优先）；
 * 2. 模型池里启用中的 openai-compatible 端点（调用 /audio/transcriptions，密钥只在引擎侧使用）。
 * 两者都没有时明确报错，不做静默失败。
 */

export interface TranscribeResult {
  text: string;
  /** 实际使用的识别通道 */
  via: "whisper-cli" | "endpoint";
  endpointId?: string;
}

const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

function extOf(mimeType?: string): string {
  const mime = (mimeType ?? "").toLowerCase();
  if (mime.includes("wav")) return "wav";
  if (mime.includes("mp4") || mime.includes("m4a")) return "m4a";
  if (mime.includes("mpeg") || mime.includes("mp3")) return "mp3";
  if (mime.includes("ogg")) return "ogg";
  return "webm";
}

function tail(text: string, max = 400): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed;
}

function pickEndpoint(endpointId: string) {
  const rows = daemonDb.listPersistedEndpoints().filter((row) => row.enabled === 1 && row.provider_type === "openai-compatible");
  if (endpointId) {
    const hit = rows.find((row) => row.endpoint_id === endpointId);
    if (!hit) throw new Error(`指定的语音识别端点不可用（未启用或不是 openai-compatible）: ${endpointId}`);
    return hit;
  }
  return rows[0];
}

export interface VoiceChannelStatus {
  ok: boolean;
  channel: "whisper-cli" | "endpoint" | "none";
  /** 可用时是通道标识，不可用时是明确原因 */
  detail: string;
}

/** 语音识别通道自检（设置页「语音 → 自检」）：不录音、不发请求，只核对配置是否真的可用 */
export function voiceChannelStatus(): VoiceChannelStatus {
  const voice = engineSettings.get().voice;
  const whisper = voice.whisperPath.trim();
  if (whisper) {
    if (!fs.existsSync(whisper)) {
      return { ok: false, channel: "whisper-cli", detail: `本机 whisper 可执行文件不存在: ${whisper}` };
    }
    try {
      fs.accessSync(whisper, fs.constants.X_OK);
    } catch {
      return { ok: false, channel: "whisper-cli", detail: `本机 whisper 没有执行权限: ${whisper}` };
    }
    return { ok: true, channel: "whisper-cli", detail: whisper };
  }
  try {
    const endpoint = pickEndpoint(voice.endpointId.trim());
    if (!endpoint) {
      return {
        ok: false,
        channel: "none",
        detail: "未配置语音识别通道：指定本机 whisper 可执行文件，或在模型池里添加一个 openai-compatible 端点"
      };
    }
    if (!endpoint.base_url) {
      return { ok: false, channel: "endpoint", detail: `端点 ${endpoint.endpoint_id} 没有 base_url，无法调用语音识别` };
    }
    return { ok: true, channel: "endpoint", detail: endpoint.endpoint_id };
  } catch (err) {
    return { ok: false, channel: "endpoint", detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function transcribeAudio(params: {
  audioBase64: string;
  mimeType?: string;
  language?: string;
}): Promise<TranscribeResult> {
  const base64 = params.audioBase64.replace(/^data:[^,]+,/, "");
  const buffer = Buffer.from(base64, "base64");
  if (buffer.length === 0) throw new Error("录音为空");
  if (buffer.length > MAX_AUDIO_BYTES) throw new Error("录音超过 25MB 上限");

  const voice = engineSettings.get().voice;
  const language = (params.language ?? voice.language).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-voice-"));
  const file = path.join(dir, `audio.${extOf(params.mimeType)}`);
  fs.writeFileSync(file, buffer);

  try {
    // 1) 本机 whisper 可执行文件
    const whisper = voice.whisperPath.trim();
    if (whisper) {
      if (!fs.existsSync(whisper)) throw new Error(`本机 whisper 可执行文件不存在: ${whisper}`);
      const args = [file, "--output_format", "txt", "--output_dir", dir];
      if (language) args.push("--language", language);
      const res = spawnSync(whisper, args, { encoding: "utf8", timeout: 300_000, maxBuffer: 16 * 1024 * 1024 });
      if (res.error) throw new Error(`本机 whisper 调用失败: ${String((res.error as Error).message ?? res.error)}`);
      const txtPath = path.join(dir, `${path.basename(file, path.extname(file))}.txt`);
      const text = fs.existsSync(txtPath) ? fs.readFileSync(txtPath, "utf8") : `${res.stdout ?? ""}`;
      if (res.status !== 0 && !text.trim()) {
        throw new Error(`本机 whisper 退出码 ${res.status}: ${tail(`${res.stderr ?? ""}`)}`);
      }
      return { text: text.trim(), via: "whisper-cli" };
    }

    // 2) openai-compatible 端点的 /audio/transcriptions
    const endpoint = pickEndpoint(voice.endpointId.trim());
    if (!endpoint) {
      throw new Error(
        "未配置语音识别通道：请在设置页「语音」里指定本机 whisper 可执行文件，或在模型池里添加一个 openai-compatible 端点"
      );
    }
    if (!endpoint.base_url) throw new Error(`端点 ${endpoint.endpoint_id} 没有 base_url，无法调用语音识别`);
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: params.mimeType ?? "audio/webm" }), path.basename(file));
    form.append("model", endpoint.actual_model_name || "whisper-1");
    if (language) form.append("language", language);

    const res = await fetch(`${endpoint.base_url.replace(/\/+$/, "")}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${endpoint.api_key}` },
      body: form,
      signal: AbortSignal.timeout(120_000)
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`语音识别端点返回 ${res.status}: ${tail(detail)}`);
    }
    const data = (await res.json()) as { text?: string };
    return { text: String(data.text ?? "").trim(), via: "endpoint", endpointId: endpoint.endpoint_id };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
