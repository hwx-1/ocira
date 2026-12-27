/** Local to the sign-in screen. Never store the one-time code in a request ticket. */
export interface LoginCodeTicket {
  email: string;
  resendAt: number;
}

export interface LoginPhoneCodeTicket {
  phone: string;
  resendAt: number;
}

export const COUNTRY_CODES: ReadonlyArray<{ code: string; label: string }> = [
  { code: "+86", label: "中国大陆" },
  { code: "+852", label: "香港" },
  { code: "+853", label: "澳门" },
  { code: "+886", label: "台湾" },
  { code: "+1", label: "美国/加拿大" },
  { code: "+44", label: "英国" },
  { code: "+81", label: "日本" },
  { code: "+65", label: "新加坡" },
  { code: "+61", label: "澳大利亚" },
  { code: "+49", label: "德国" }
];

const E164_RE = /^\+[1-9]\d{6,14}$/;
const CN_MOBILE_RE = /^\+861[3-9]\d{9}$/;

export function loginEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export function loginPhone(raw: string, defaultCountryCode = "+86"): string | null {
  const ascii = raw
    .replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xff10))
    .replace(/＋/g, "+")
    .trim();
  if (!ascii) return null;
  let cleaned = ascii.replace(/[\s\-().]/g, "");
  if (cleaned.startsWith("00")) {
    cleaned = `+${cleaned.slice(2)}`;
  } else if (!cleaned.startsWith("+")) {
    if (!/^\d+$/.test(cleaned)) return null;
    const prefix = defaultCountryCode.trim().replace(/[^\d+]/g, "");
    const cc = prefix.startsWith("+") ? prefix : `+${prefix}`;
    if (!/^\+[1-9]\d{0,3}$/.test(cc)) return null;
    cleaned = `${cc}${cleaned}`;
  }
  if (!E164_RE.test(cleaned)) return null;
  if (cleaned.startsWith("+86") && !CN_MOBILE_RE.test(cleaned)) return null;
  return cleaned;
}

export function formatPhoneDisplay(phone: string): string {
  const normalized = loginPhone(phone) ?? phone.trim();
  if (normalized.startsWith("+86") && normalized.length === 14) {
    const local = normalized.slice(3);
    return `+86 ${local.slice(0, 3)} ${local.slice(3, 7)} ${local.slice(7)}`;
  }
  return normalized;
}

export function userAccountLabel(user?: { email?: string; phone?: string | null } | null): string {
  if (!user) return "";
  if (user.email) return user.email;
  if (user.phone) return formatPhoneDisplay(user.phone);
  return "";
}

export function loginDigits(raw: string): string {
  return raw.replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xff10))
    .replace(/\D/g, "")
    .slice(0, 6);
}

export function loginCodeTicket(email: string, now = Date.now()): LoginCodeTicket {
  return { email, resendAt: now + 60_000 };
}

export function loginPhoneCodeTicket(phone: string, now = Date.now()): LoginPhoneCodeTicket {
  return { phone, resendAt: now + 60_000 };
}

// An absolute deadline survives iOS suspending JS while the user checks Mail or SMS.
export function retrySeconds(ticket: LoginCodeTicket | null, email: string, now = Date.now()): number {
  if (!ticket || ticket.email !== loginEmail(email)) return 0;
  return Math.max(0, Math.ceil((ticket.resendAt - now) / 1_000));
}

export function phoneRetrySeconds(
  ticket: LoginPhoneCodeTicket | null,
  phone: string,
  countryCode = "+86",
  now = Date.now()
): number {
  const normalized = loginPhone(phone, countryCode);
  if (!ticket || !normalized || ticket.phone !== normalized) return 0;
  return Math.max(0, Math.ceil((ticket.resendAt - now) / 1_000));
}

/** Bound the network phase only. Never interrupt keychain persistence or a browser login. */
export async function withLoginTimeout<T>(
  request: (signal: AbortSignal) => Promise<T>,
  timeoutMs = 20_000
): Promise<T> {
  const controller = new AbortController();
  // Also bound response decoding on transports that ignore abort after headers.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("连接超时，请检查网络后重试"));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([request(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const BROWSER_RETURN_GRACE_MS = 3000;

export function oauthBrowserLifecycle(
  current: { leftApp: boolean; returnDeadline: number | null },
  state: string,
  now = Date.now()
): { leftApp: boolean; returnDeadline: number | null } {
  if (state === "background") return { leftApp: true, returnDeadline: null };
  if (state === "active" && current.leftApp) {
    return { leftApp: false, returnDeadline: now + BROWSER_RETURN_GRACE_MS };
  }
  return current;
}
