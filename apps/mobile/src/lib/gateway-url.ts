/** Only accept a gateway origin with an optional API path prefix. */
export function normalizeGatewayUrl(raw: string, httpsOnly: boolean): string | null {
  const input = raw.trim();
  if (/[\s\\]/u.test(input) || !/^https?:\/\//i.test(input)) return null;
  try {
    const url = new URL(input);
    if (!url.hostname || (url.protocol !== "https:" && (httpsOnly || url.protocol !== "http:")) ||
        url.username || url.password || input.includes("?") || input.includes("#")) return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}
