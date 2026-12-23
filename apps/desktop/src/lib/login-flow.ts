import { formatCloudPhone, normalizeCloudPhone } from "@myagent/protocol-sdk";

export type AuthChannel = "email" | "phone";

export interface CountryCodeOption {
  code: string;
  label: string;
  shortLabel: string;
}

export const COUNTRY_CODES: readonly CountryCodeOption[] = [
  { code: "+86", label: "中国大陆 (+86)", shortLabel: "+86" },
  { code: "+852", label: "中国香港 (+852)", shortLabel: "+852" },
  { code: "+853", label: "中国澳门 (+853)", shortLabel: "+853" },
  { code: "+886", label: "中国台湾 (+886)", shortLabel: "+886" },
  { code: "+1", label: "美国 / 加拿大 (+1)", shortLabel: "+1" },
  { code: "+44", label: "英国 (+44)", shortLabel: "+44" },
  { code: "+81", label: "日本 (+81)", shortLabel: "+81" },
  { code: "+65", label: "新加坡 (+65)", shortLabel: "+65" },
  { code: "+61", label: "澳大利亚 (+61)", shortLabel: "+61" },
  { code: "+49", label: "德国 (+49)", shortLabel: "+49" }
];

export interface OtpTicket {
  channel: AuthChannel;
  target: string;
  resendAt: number;
}

export function normalizeLoginEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export function normalizeLoginPhone(raw: string, countryCode = "+86"): string | null {
  return normalizeCloudPhone(raw, countryCode);
}

export function extractOtpDigits(raw: string): string {
  return raw
    .replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xff10))
    .replace(/\D/g, "")
    .slice(0, 6);
}

export function createOtpTicket(channel: AuthChannel, target: string, now = Date.now()): OtpTicket {
  return { channel, target, resendAt: now + 60_000 };
}

export function remainingCooldownSeconds(
  ticket: OtpTicket | null,
  channel: AuthChannel,
  target: string | null,
  now = Date.now()
): number {
  if (!ticket || !target || ticket.channel !== channel || ticket.target !== target) return 0;
  return Math.max(0, Math.ceil((ticket.resendAt - now) / 1_000));
}

export function formatOtpTarget(channel: AuthChannel, target: string): string {
  return channel === "phone" ? formatCloudPhone(target) : target;
}
