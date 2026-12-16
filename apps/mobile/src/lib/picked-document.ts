// Metro selects picked-document.android.ts on Android. iOS and Harmony retain
// their cache/data URL path, including metadata-only presentation on read error.
export const copyPickedDocuments = true;

export async function readPickedDocument(
  asset: { uri: string; size?: number; name: string },
  text: boolean
): Promise<{ size: number; textContent?: string }> {
  const size = asset.size ?? 0;
  if (size > 10 * 1024 * 1024) throw new Error(`文件「${asset.name}」超过 10MB 上限`);
  if (text) {
    try {
      const raw = await (await fetch(asset.uri)).text();
      const textContent = raw.length > 32_000
        ? `${raw.slice(0, 32_000)}\n…（内容过长，已截断前 32000 字符）`
        : raw;
      return { size, textContent };
    } catch { /* Non-native previews may not be available; UI labels these metadata-only. */ }
  }
  return { size };
}
