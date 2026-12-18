import { createHash } from "node:crypto";

export const CODEX_GUARDIAN_REVISION = "14cc20e95e9a22439fdd9a5ae1a52a6b3269263e";
const root = "https://api.github.com/repos/openai/codex/contents/codex-rs/prompts/templates/guardian/";
const hashes = {
  "policy.md": "e6b0cf0a2e1c4cabc0a37ac2a0bc424ddd7c89e85d049e32d281a8db6e8d3ce6",
  "policy_template.md": "14cdb20e67bff950825da3666ab5fab3b740a7896abcc3ef6194bc65a869cd4d"
} as const;

export async function readGuardianSource(file: keyof typeof hashes, signal: AbortSignal, request: typeof fetch = fetch): Promise<string> {
  const response = await request(`${root}${file}?ref=${CODEX_GUARDIAN_REVISION}`, {
    signal, redirect: "error", credentials: "omit",
    headers: { Accept: "application/vnd.github.raw+json", "User-Agent": "Ocira-Codex-Guardian" }
  });
  if (!response.ok || !response.body) throw new Error("Could not read pinned Codex Guardian source");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 64 * 1024) throw new Error("Pinned Codex Guardian source exceeds its size limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  if (createHash("sha256").update(bytes).digest("hex") !== hashes[file]) throw new Error("Codex Guardian source checksum mismatch");
  return bytes.toString("utf8");
}

let verified: { policy: string; template: string } | undefined;
export async function loadGuardianSource(signal: AbortSignal) {
  signal.throwIfAborted();
  if (verified) return verified;
  const [policy, template] = await Promise.all([
    readGuardianSource("policy.md", signal), readGuardianSource("policy_template.md", signal)
  ]);
  signal.throwIfAborted();
  return verified = { policy, template };
}
