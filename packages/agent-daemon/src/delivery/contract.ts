import { z } from "zod";
import { relativeName } from "../sandbox/write-scope.js";

/** Contract paths are relative to the primary project. They are obligations, never permission. */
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

// Older planners supply only an instruction. Recognise explicit file operands in a single
// imperative clause. Never grant access, infer a write scope or treat mentioned inputs as outputs.
function legacyOperands(text: string): DeliveryContract {
  const files: DeliveryContract = { inputs: [], outputs: [] };
  for (const clause of text.split(/[\n，。；！？,;!?]/u)) {
    if (/(?:不要|无需|不必|禁止|不允许|不得|不能|不需要|先不|暂不|不用|按需|例如|比如|示例|\b(?:example|without|optional|if needed|do not|don't|never)\b)/iu.test(clause)) continue;
    const operands = /(读取|读入|新增|新建|写入|生成|保存到|交付|创建|修改|编辑|更新|\b(?:read|create|write|edit|update|deliver)\b)(?:文件)?\s*[:：]?\s*(?:[`"'“]([^`"'”\n]{1,512})[`"'”]|([\p{L}\p{N}_@./+-]{1,510}\.[a-z0-9]{1,12})(?=$|[\s）)]|\.(?:$|\s)))/giu;
    for (const match of clause.matchAll(operands)) {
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
