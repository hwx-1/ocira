// Build-only. The daemon never downloads weights or sends text to a model server.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const model = JSON.parse(readFileSync(new URL("../src/rag/model.json", import.meta.url), "utf8"));
const directory = fileURLToPath(new URL("../models/", import.meta.url));
const target = path.join(directory, "blink.bin");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");

function systemProxy() {
  if (process.platform !== "darwin" || process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.ALL_PROXY || process.env.all_proxy) return [];
  const settings = execFileSync("/usr/sbin/scutil", ["--proxy"], { encoding: "utf8" });
  const host = /HTTPSProxy\s*:\s*(\S+)/.exec(settings)?.[1];
  const port = /HTTPSPort\s*:\s*(\d+)/.exec(settings)?.[1];
  return /HTTPSEnable\s*:\s*1/.test(settings) && host && port ? ["--proxy", `http://${host}:${port}`] : [];
}

function source(staging, name) {
  const local = process.env.OCIRA_RAG_MODEL_DIR;
  const file = path.join(local || staging, name);
  if (!local) {
    const url = `https://huggingface.co/${model.name}/resolve/${model.revision}/${name}?download=true`;
    execFileSync(process.platform === "win32" ? "curl.exe" : "curl", [
      "--disable", "--proto", "=https", "--proto-redir", "=https", "--fail", "--silent", "--show-error",
      "--location", "--retry", "3", "--retry-all-errors", "--connect-timeout", "20", "--max-time", "300",
      ...systemProxy(), "--output", file, url
    ], { stdio: "inherit" });
  }
  const bytes = readFileSync(file);
  if (sha(bytes) !== model.files[name]) throw new Error(`RAG 模型文件校验失败 ${name}`);
  return bytes;
}

function prepare() {
  if (existsSync(target) && sha(readFileSync(target)) === model.bundle) return;
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(path.join(directory, ".build-"));
  try {
    // Keep original safetensors bytes and append the exact ID-ordered vocabulary.
    // No tokenizer JSON or Python dependency in the installed application.
    const weights = source(staging, "model.safetensors");
    const tokenizer = JSON.parse(source(staging, "tokenizer.json").toString("utf8"));
    const vocabulary = [];
    for (const [token, id] of Object.entries(tokenizer.model.vocab)) vocabulary[id] = token;
    for (const { content, id } of tokenizer.added_tokens) vocabulary[id] = content;
    const packed = Buffer.concat([weights, Buffer.from(vocabulary.join("\n"))]);
    if (sha(packed) !== model.bundle) throw new Error("RAG 模型打包校验失败");
    const output = path.join(staging, "blink.bin");
    writeFileSync(output, packed);
    renameSync(output, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

prepare();
