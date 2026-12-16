import { requireOptionalNativeModule } from "expo";

interface DocumentsModule {
  preview(uri: string, text: boolean): Promise<{ size: number; text?: string | null }>;
}

// Never let the picker copy unbounded files synchronously in onActivityResult.
export const copyPickedDocuments = false;

export async function readPickedDocument(
  asset: { uri: string; size?: number; name: string },
  text: boolean
): Promise<{ size: number; textContent?: string }> {
  const max = 10 * 1024 * 1024;
  const tooLarge = () => new Error(`文件「${asset.name}」超过 10 MiB 上限，请选择较小的文件`);
  if (asset.size != null && asset.size > max) throw tooLarge();
  const documents = requireOptionalNativeModule<DocumentsModule>("OciraDocuments");
  if (!documents) throw new Error("当前客户端不支持 Android 文档读取，请更新安装包");
  if (!asset.uri.startsWith("content://")) throw new Error("请选择系统文件选择器中的文档");
  let result;
  try {
    result = await documents.preview(asset.uri, text);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "ERR_DOCUMENT_TOO_LARGE") throw tooLarge();
    throw new Error(`无法读取「${asset.name}」，请先保存到本机后重新选择`);
  }
  if (result.size > max) throw tooLarge();
  if (text && !result.text?.trim()) throw new Error(`「${asset.name}」未读到文字，请检查文件内容`);
  return { size: result.size, textContent: text ? result.text ?? undefined : undefined };
}
