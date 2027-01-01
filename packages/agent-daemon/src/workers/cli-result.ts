import path from "node:path";

type Protocol = "codex" | "agy" | "claude";
export type CliResult = { workerId: string; protocol: Protocol; exitCode: 0; text: string };

export type CliReceipt = CliResult & { round: number; instructionId: number };

/** Inspect argv before the spec separator. User prompts, terminal echoes and
 * ordinary interactive sessions can never opt into machine completion. */
export function cliProtocol(command: string[]): Protocol | undefined {
  const [bin, ...args] = command;
  if (!bin) return;
  const name = path.basename(bin).replace(/\.(?:cmd|exe|bat)$/i, "");
  const flags = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length);
  if (name === "codex" && flags[0] === "exec" && flags.includes("--json")) return "codex";
  const output = flags.indexOf("--output-format");
  if (output < 0 || flags[output + 1] !== "stream-json" || !(flags.includes("--print") || flags.includes("-p"))) return;
  if (name === "agy" || name === "claude") return name;
}

/** Only the last, complete result of a successful one-shot process counts.
 * A TUI screen, silence, a truncated event or exit 0 by itself is not proof. */
export function readCliResult(workerId: string, command: string[], buffer: string,
  code: number | null, signal?: number | NodeJS.Signals): CliResult | undefined {
  const protocol = cliProtocol(command);
  if (!protocol || code !== 0 || signal) return;
  const lines = buffer.trimEnd().split("\n").filter(s => s.trim());
  if (!lines.length) return;
  try {
    const final = JSON.parse(lines.pop()!);
    let text: unknown;
    if (protocol === "codex" && final.type === "turn.completed" && !final.error) {
      for (const line of lines.reverse()) {
        const event = JSON.parse(line);
        if (event.type === "item.completed" && event.item?.type === "agent_message") {
          text = event.item.text;
          break;
        }
        if (event.type === "error" || event.type?.startsWith("turn.")) return;
      }
    }
    if (protocol === "agy" && final.event === "result" && final.result?.status === "SUCCESS" && !final.result.error) {
      text = final.result.response;
    }
    if (protocol === "claude" && final.type === "result" && final.subtype === "success" && final.is_error === false) {
      text = final.result;
    }
    if (typeof text === "string" && text.trim()) return { workerId, protocol, exitCode: 0, text: text.trim() };
  } catch { /* Non-JSON and partial terminal screens require a review. */ }
}
