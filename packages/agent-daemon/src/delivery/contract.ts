import { z } from "zod";
import { relativeName } from "../sandbox/write-scope.js";

/** Paths are relative to the primary project. Inputs are hints, outputs are obligations, neither grants permission. */
export const contractPath = z.string().transform((raw, ctx) => {
  try { return relativeName(raw, true); }
  catch {
    ctx.addIssue({ code: "custom", message: "交付目标必须为项目内明确的相对文件路径" });
    return z.NEVER;
  }
});
export const contractPaths = z.array(contractPath).max(16);

export interface DeliveryContract {
  inputs: string[];
  outputs: string[];
}

// A bare 不 / 勿 is common in handoffs ("读取 a.ts，不修改 b.ts").
// Remove just the negated verb. A later imperative in the same clause still
// needs its own delivery proof.
export function withoutNegatedWrites(text: string) {
  return text.replace(/(?:不要|不得|无需|不必|不许|禁止|不允许|不能|不需要|不用|不|勿)(?:再|直接|擅自|实际)?(?:修改|更改|改动|写入|变更|编辑|生成|新增|新建|创建|删除|更新|保存|提交|编写|落盘|改|写)|\b(?:do not|don't|never|without)\s+(?:modify\w*|modifying|chang\w*|edit\w*|writ\w*|creat\w*|updat\w*|commit\w*)\b/giu, " ");
}

// Older planners supply only an instruction. Recognise explicit file operands in a single
// imperative clause. Never grant access, infer a write scope or treat mentioned inputs as outputs.
function legacyOperands(text: string): DeliveryContract {
  const files: DeliveryContract = { inputs: [], outputs: [] };
  for (const clause of text.split(/[\n，。；！？,;!?]/u)) {
    if (/(?:不要|无需|不必|禁止|不允许|不得|不能|不需要|先不|暂不|不用|按需|例如|比如|示例|\b(?:example|without|optional|if needed|do not|don't|never)\b)/iu.test(clause)) continue;
    const operands = /(读取|读入|新增|新建|写入|生成|保存到|交付|创建|修改|编辑|更新|\b(?:read|create|write|edit|update|deliver)\b)(?:文件)?\s*[:：]?\s*(?:[`"'“]([^`"'”\n]{1,512})[`"'”]|([\p{L}\p{N}_@./+-]{1,510}\.[a-z0-9]{1,12})(?=$|[\s）)]|\.(?:$|\s)))/giu;
    for (const match of withoutNegatedWrites(clause).matchAll(operands)) {
      const path = match[2] ?? match[3];
      if (!path || !/[^/\\]\.[a-z0-9]{1,12}$/iu.test(path)) continue;
      const parsed = contractPath.safeParse(path);
      if (parsed.success) files[/^(?:读取|读入|read)$/i.test(match[1]) ? "inputs" : "outputs"].push(parsed.data);
    }
  }
  return files;
}

export function deliveryContract(instruction: string, declared?: Partial<DeliveryContract>): DeliveryContract | undefined {
  const legacy = declared?.inputs && declared.outputs ? declared : legacyOperands(instruction);
  const normalized = (names: string[]) => [...new Set(contractPaths.parse(names))];
  const inputs = normalized(declared?.inputs ?? legacy.inputs ?? []);
  const outputs = normalized(declared?.outputs ?? legacy.outputs ?? []);
  return inputs.length || outputs.length ? { inputs, outputs } : undefined;
}
