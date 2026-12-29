import fs from "node:fs";

/** Path strings alone cannot tell whether the reviewed directory still exists. */
export function captureDirectory(input: string) {
  if (!input.trim()) throw new Error("工作目录不能为空");
  const real = fs.realpathSync.native(input);
  const stat = fs.statSync(real, { bigint: true });
  if (!stat.isDirectory()) throw new Error("工作目录必须是文件夹");
  return { input, real, dev: stat.dev, ino: stat.ino };
}

export function tryCaptureDirectory(input: string) {
  try { return captureDirectory(input); }
  catch { return { input, real: input, dev: undefined, ino: undefined }; }
}

export function sameDirectory(original: ReturnType<typeof tryCaptureDirectory>) {
  const current = tryCaptureDirectory(original.input);
  return current.real === original.real && current.dev === original.dev && current.ino === original.ino;
}
