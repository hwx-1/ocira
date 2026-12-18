import { expect, it, vi } from "vitest";
import { formatGuardianSystem, reviewWithGuardian } from "./guardian-review.js";
import { readGuardianSource } from "./codex-guardian-source.js";

const evidence = { userRequest: "create docs/test.md", path: "docs/test.md", patch: "+test" };
const good = { risk_level: "low", user_authorization: "high", outcome: "allow", rationale: "fixture" };
const fixture = async () => ({ policy: "fixture rules", template: "{{ tenant_policy_config }}\n{{ extra_policy }}" });
const review = (...args: Parameters<typeof reviewWithGuardian>) => reviewWithGuardian(args[0], args[1], args[2], fixture);

it("formats verified policy and rejects unpinned upstream bytes", async () => {
  expect(formatGuardianSystem(await fixture())).toContain("fixture rules");
  const substitute = vi.fn(async () => new Response("substituted bytes"));
  await expect(readGuardianSource("policy.md", new AbortController().signal, substitute)).rejects.toThrow(/checksum mismatch/);
  expect(substitute).toHaveBeenCalledWith(expect.stringContaining("14cc20e95e9a22439fdd9a5ae1a52a6b3269263e"), expect.objectContaining({ redirect: "error", credentials: "omit" }));
});
it("does not call the model when source validation fails", async () => {
  const assess = vi.fn(async () => good);
  expect(await reviewWithGuardian(evidence, new AbortController().signal, assess, async () => { throw Error("bad checksum"); })).toBe("unavailable");
  expect(assess).not.toHaveBeenCalled();
});

it("requires valid explicit low-risk authorization and never allows on timeout", async () => {
  const signal = new AbortController();
  const assess = vi.fn(async () => good);
  expect(await review(evidence, signal.signal, assess)).toBe("allowed");
  expect(assess.mock.calls).toHaveLength(1);
  expect(await review(evidence, signal.signal, async () => ({ ...good, risk_level: "critical" }))).toBe("denied");
  expect(await review(evidence, signal.signal, async () => ({ ...good, user_authorization: "low" }))).toBe("denied");
  expect(await review(evidence, signal.signal, async () => "allow")).toBe("unavailable");
  const wait = review(evidence, signal.signal, () => new Promise(() => {}));
  signal.abort();
  expect(await wait).toBe("unavailable");
});

it("routes exact terminal command evidence without inventing a file change", async () => {
  const assess = vi.fn(async (_input: { prompt: string }) => good);
  const value = "/usr/bin/stat docs/notes.md";
  expect(await review({ userRequest: "inspect file metadata", command: value }, new AbortController().signal, assess)).toBe("allowed");
  expect(JSON.parse(assess.mock.calls[0][0].prompt).action).toEqual({
    type: "exec_command", command: value, sandbox: "workspace-write", network: false
  });
});
