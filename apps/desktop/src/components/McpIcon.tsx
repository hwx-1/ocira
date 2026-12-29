import React from "react";
import { matchMainstreamMcpServer } from "@myagent/protocol-sdk";

const EXTRA_BRAND_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/figma/i, "figma"],
  [/canva|可画/i, "canva"],
  [/github/i, "github"],
  [/gitlab/i, "gitlab"],
  [/linear/i, "linear"],
  [/atlassian|jira|confluence/i, "atlassian"],
  [/sentry/i, "sentry"],
  [/context7|upstash/i, "context7"],
  [/deepwiki/i, "deepwiki"],
  [/microsoft|azure/i, "microsoft"],
  [/notion/i, "notion"],
  [/slack/i, "slack"],
  [/feishu|lark|飞书/i, "feishu"],
  [/asana/i, "asana"],
  [/zapier/i, "zapier"],
  [/supabase/i, "supabase"],
  [/cloudflare/i, "cloudflare"],
  [/vercel/i, "vercel"],
  [/neon/i, "neon"],
  [/postgres|postgresql/i, "postgres"],
  [/mongo/i, "mongodb"],
  [/playwright/i, "playwright"],
  [/chrome|devtools|puppeteer/i, "chrome"],
  [/\bexa\b|mcp\.exa\.ai/i, "exa"],
  [/firecrawl/i, "firecrawl"],
  [/tavily/i, "tavily"],
  [/brave/i, "brave"],
  [/amap|gaode|高德/i, "amap"],
  [/stripe/i, "stripe"],
  [/paypal/i, "paypal"],
  [/posthog/i, "posthog"],
  [/hugging\s*face|huggingface/i, "huggingface"],
  [/sequential[\s-]*thinking/i, "sequential-thinking"],
  [/filesystem|file[\s-]*system/i, "filesystem"],
  [/server-memory|\bmemory\b/i, "memory"],
  [/server-fetch|\bfetch\b/i, "fetch"],
  [/server-git|\bgit\b/i, "git"],
  [/docker/i, "docker"],
  [/redis/i, "redis"],
  [/sqlite/i, "sqlite"],
  [/google[\s-]*drive|gdrive|google[\s-]*workspace/i, "google-drive"],
  [/obsidian/i, "obsidian"],
  [/discord/i, "discord"]
];

/** Pure local resolution (zero runtime network requests, zero privacy leakage). */
export function resolveMcpBrandId(input: {
  brand?: string | null;
  id?: string | null;
  name?: string | null;
  url?: string | null;
  args?: readonly string[] | null;
  packageName?: string | null;
}): string {
  if (input.brand) return input.brand.toLowerCase();
  const matched = matchMainstreamMcpServer({
    name: input.name,
    url: input.url,
    args: input.args,
    packageName: input.packageName
  });
  if (matched) return matched.brand;
  const text = [input.id, input.name, input.packageName, input.url, ...(input.args ?? [])]
    .filter(Boolean)
    .join(" ");
  for (const [pattern, brand] of EXTRA_BRAND_PATTERNS) {
    if (pattern.test(text)) return brand;
  }
  return "mcp";
}

function BrandGlyph({ brand, size }: { brand: string; size: number }) {
  const uid = React.useId().replace(/:/g, "");
  switch (brand) {
    case "figma":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M8.5 21a3.25 3.25 0 0 0 3.25-3.25V14.5H8.5a3.25 3.25 0 0 0 0 6.5Z" fill="#0ACF83" />
          <path d="M5.25 11.25A3.25 3.25 0 0 1 8.5 8h3.25v6.5H8.5a3.25 3.25 0 0 1-3.25-3.25Z" fill="#A259FF" />
          <path d="M5.25 4.75A3.25 3.25 0 0 1 8.5 1.5h3.25V8H8.5a3.25 3.25 0 0 1-3.25-3.25Z" fill="#F24E1E" />
          <path d="M11.75 1.5H15a3.25 3.25 0 0 1 0 6.5h-3.25V1.5Z" fill="#FF7262" />
          <circle cx="15" cy="11.25" r="3.25" fill="#1ABCFE" />
        </svg>
      );
    case "canva":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={`canva-${uid}`} x1="2" y1="22" x2="22" y2="2" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#00C4CC" />
              <stop offset="55%" stopColor="#3B82F6" />
              <stop offset="100%" stopColor="#7D2AE8" />
            </linearGradient>
          </defs>
          <circle cx="12" cy="12" r="10.5" fill={`url(#canva-${uid})`} />
          <path
            d="M15.8 14.35c-.78 1.58-2.25 2.75-4.12 2.75-2.55 0-4.23-1.95-4.23-4.65 0-3.2 2.2-5.65 5.05-5.65 1.85 0 3.15 1 3.35 2.38.12.82-.35 1.48-1.08 1.52-.62.04-1.05-.34-1.15-.9-.12-.66-.56-1.15-1.32-1.15-1.42 0-2.52 1.56-2.52 3.72 0 1.72.88 2.86 2.22 2.86 1.06 0 1.86-.64 2.4-1.66.25-.48.78-.62 1.18-.38.38.23.48.72.22 1.16Z"
            fill="#FFFFFF"
          />
        </svg>
      );
    case "github":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M12 2C6.475 2 2 6.475 2 12c0 4.425 2.862 8.163 6.838 9.488.5.087.687-.213.687-.476 0-.237-.013-1.025-.013-1.862-2.512.463-3.162-.613-3.362-1.175-.113-.288-.6-1.175-1.025-1.413-.35-.187-.85-.65-.013-.662.788-.013 1.35.725 1.538 1.025.9 1.512 2.337 1.087 2.912.825.088-.65.35-1.088.638-1.338-2.225-.25-4.55-1.112-4.55-4.937 0-1.088.387-1.988 1.025-2.688-.1-.25-.45-1.275.1-2.65 0 0 .837-.262 2.75 1.025a9.28 9.28 0 0 1 2.5-.337c.85 0 1.7.112 2.5.337 1.912-1.3 2.75-1.025 2.75-1.025.55 1.375.2 2.4.1 2.65.637.7 1.025 1.588 1.025 2.688 0 3.837-2.337 4.687-4.562 4.937.362.313.675.913.675 1.85 0 1.338-.013 2.413-.013 2.75 0 .263.188.575.688.475A10.013 10.013 0 0 0 22 12c0-5.525-4.475-10-10-10Z"
          />
        </svg>
      );
    case "gitlab":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 21.3 15.65 10.1H8.35L12 21.3Z" fill="#E24329" />
          <path d="M12 21.3 8.35 10.1H3.2L12 21.3Z" fill="#FC6D26" />
          <path d="M3.2 10.1 2.08 13.55a.75.75 0 0 0 .27.84L12 21.3 3.2 10.1Z" fill="#FCA326" />
          <path d="M3.2 10.1h5.15L6.14 3.3a.38.38 0 0 0-.72 0L3.2 10.1Z" fill="#E24329" />
          <path d="M12 21.3 15.65 10.1h5.15L12 21.3Z" fill="#FC6D26" />
          <path d="M20.8 10.1l1.12 3.45a.75.75 0 0 1-.27.84L12 21.3l8.8-11.2Z" fill="#FCA326" />
          <path d="M20.8 10.1h-5.15l2.21-6.8a.38.38 0 0 1 .72 0l2.22 6.8Z" fill="#E24329" />
        </svg>
      );
    case "linear":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M3.24 13.86a9.2 9.2 0 0 0 6.9 6.9l-6.9-6.9Zm-.34-2.43 9.67 9.67c.64-.04 1.26-.15 1.85-.31L3.21 9.58c-.16.59-.27 1.21-.31 1.85Zm.85-3.44 12.26 12.26c.5-.24.98-.52 1.43-.84L4.59 6.56c-.32.45-.6.93-.84 1.43Zm2.03-2.66 12.89 12.89c.38-.38.73-.8 1.04-1.24L7.02 4.29c-.44.31-.86.66-1.24 1.04Zm2.8-1.91 12 12a9.23 9.23 0 0 0-12-12Z"
            fill="#5E6AD2"
          />
        </svg>
      );
    case "atlassian":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={`atl-${uid}`} x1="9.5" y1="11.5" x2="5" y2="20" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#0052CC" />
              <stop offset="100%" stopColor="#2684FF" />
            </linearGradient>
          </defs>
          <path
            d="M7.68 11.42c-.34-.44-.94-.39-1.18.12l-4.26 8.53a.68.68 0 0 0 .61.98h5.94c.27 0 .51-.15.62-.4 1.28-2.65.5-6.67-1.73-9.23Z"
            fill={`url(#atl-${uid})`}
          />
          <path
            d="M11.63 3.24a12.48 12.48 0 0 0-.64 11.22l2.97 5.95c.11.24.36.4.63.4h6.06a.68.68 0 0 0 .61-.98L12.83 3.23a.66.66 0 0 0-1.2.01Z"
            fill="#2684FF"
          />
        </svg>
      );
    case "sentry":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="oc-mcp-mark--sentry" aria-hidden="true">
          <path
            d="M13.28 3.65a1.48 1.48 0 0 0-2.56 0L7.6 9.05l1.62.94 3.12-5.4 5.95 10.3h-2.46a7.3 7.3 0 0 0-4.96-6.24l-.93 1.61a5.45 5.45 0 0 1 4.02 4.63h-2.58a3.62 3.62 0 0 0-2.57-2.64l-.94 1.62a1.78 1.78 0 0 1 1.6 1.02H5.7l1.82-3.14-1.62-.94-2.58 4.47a1.48 1.48 0 0 0 1.28 2.22h5.27c.2-2.75-1.56-5.12-4.08-5.94l.93-1.61c3.42 1.12 5.65 4.2 5.05 7.55h1.9a9.16 9.16 0 0 0-6.24-8.45l1.2-2.08a11.02 11.02 0 0 1 6.23 10.53h4.54a1.48 1.48 0 0 0 1.28-2.22L13.28 3.65Z"
            fill="currentColor"
          />
        </svg>
      );
    case "context7":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="10" fill="#059669" />
          <path d="M10.4 8.2a3.8 3.8 0 1 0 0 7.6" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" />
          <path d="M12.6 8.3h5l-3.2 7.5" stroke="#A7F3D0" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "deepwiki":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id={`dw-${uid}`} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#0EA5E9" />
              <stop offset="100%" stopColor="#4F46E5" />
            </linearGradient>
          </defs>
          <path
            d="M4.5 6.5A2.5 2.5 0 0 1 7 4h4.5v15H7a2.5 2.5 0 0 0-2.5 2.5v-15Zm15 0A2.5 2.5 0 0 0 17 4h-4.5v15H17a2.5 2.5 0 0 1 2.5 2.5v-15Z"
            fill={`url(#dw-${uid})`}
          />
          <circle cx="12" cy="10.5" r="2.1" fill="#FFFFFF" />
        </svg>
      );
    case "microsoft":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="3" width="8.4" height="8.4" rx="1" fill="#F25022" />
          <rect x="12.6" y="3" width="8.4" height="8.4" rx="1" fill="#7FBA00" />
          <rect x="3" y="12.6" width="8.4" height="8.4" rx="1" fill="#00A4EF" />
          <rect x="12.6" y="12.6" width="8.4" height="8.4" rx="1" fill="#FFB900" />
        </svg>
      );
    case "git":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M21.42 10.94 13.06 2.58a1.5 1.5 0 0 0-2.12 0L9.2 4.32l2.2 2.2a1.78 1.78 0 0 1 2.25 2.26l2.12 2.12a1.78 1.78 0 1 1-1.07 1l-1.98-1.98v5.2a1.78 1.78 0 1 1-1.46-.05V9.83a1.78 1.78 0 0 1-.97-2.34L8.12 5.32l-5.54 5.62a1.5 1.5 0 0 0 0 2.12l8.36 8.36a1.5 1.5 0 0 0 2.12 0l8.36-8.36a1.5 1.5 0 0 0 0-2.12Z"
            fill="#F05032"
          />
        </svg>
      );
    case "notion":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M5.1 4.88c.66.54.91.5 2.16.41l11.7-.7c.24 0 .04-.24-.04-.28l-1.95-1.4c-.37-.29-.87-.62-1.82-.54L3.86 3.2c-.42.04-.5.25-.34.41l1.58 1.27Zm.7 2.86v12.35c0 .66.33.91 1.07.87l12.86-.75c.75-.04.84-.5.84-1.03V6.9c0-.54-.21-.82-.67-.78l-13.44.78c-.5.04-.66.29-.66.84Zm12.74.66c.08.37 0 .74-.38.78l-.62.12v9.12c-.54.29-1.04.45-1.45.45-.66 0-.83-.2-1.33-.82l-4.07-6.39v6.18l1.29.29s0 .74-1.04.74l-2.86.17c-.08-.17 0-.58.29-.66l.75-.21v-8.17l-1.04-.08c-.08-.37.13-.91.7-.95l3.07-.21 4.24 6.47v-5.73l-1.08-.12c-.08-.46.25-.79.66-.83l2.87-.16v.21ZM2.95 2.24 14.7 1.37c1.45-.12 1.82-.04 2.74.62l3.78 2.65c.62.46.83.58.83 1.08v14.54c0 .91-.33 1.45-1.49 1.53l-13.94.83c-.87.04-1.29-.08-1.74-.66l-2.83-3.69c-.5-.66-.7-1.16-.7-1.74V3.69c0-.74.33-1.37 1.6-1.45Z" />
        </svg>
      );
    case "slack":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M6.4 14.7a1.9 1.9 0 1 1-1.9-1.9h1.9v1.9Zm.96 0a1.9 1.9 0 1 1 3.8 0v4.75a1.9 1.9 0 1 1-3.8 0V14.7Z" fill="#E01E5A" />
          <path d="M9.26 6.4a1.9 1.9 0 1 1 1.9-1.9v1.9h-1.9Zm0 .96a1.9 1.9 0 1 1 0 3.8H4.5a1.9 1.9 0 1 1 0-3.8h4.76Z" fill="#36C5F0" />
          <path d="M17.56 9.26a1.9 1.9 0 1 1 1.9 1.9h-1.9v-1.9Zm-.96 0a1.9 1.9 0 1 1-3.8 0V4.5a1.9 1.9 0 1 1 3.8 0v4.76Z" fill="#2EB67D" />
          <path d="M14.7 17.56a1.9 1.9 0 1 1-1.9 1.9v-1.9h1.9Zm0-.96a1.9 1.9 0 1 1 0-3.8h4.75a1.9 1.9 0 1 1 0 3.8H14.7Z" fill="#ECB22E" />
        </svg>
      );
    case "feishu":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M4.3 4.2c5.4 1.3 9.7 4.4 11.7 8.4l-4.2 3.1C9.5 11.4 7.1 7.8 4.3 4.2Z" fill="#00D6B9" />
          <path d="M19.8 6.4c-3.5 1.8-6.2 4.6-8 9.3l-4.5-3.2c1.8-2.3 6.5-5.6 12.5-6.1Z" fill="#3370FF" />
          <path d="M4.3 15.8c3.6 3.5 9.8 4.2 14.3.7-2.6.5-5.2-.1-7.4-1.8l-6.9 1.1Z" fill="#1456F0" />
        </svg>
      );
    case "asana":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="7.2" r="3.6" fill="#F06A6A" />
          <circle cx="6.8" cy="15.8" r="3.6" fill="#F06A6A" />
          <circle cx="17.2" cy="15.8" r="3.6" fill="#F06A6A" />
        </svg>
      );
    case "zapier":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 2.8v6.2M12 15v6.2M2.8 12H9M15 12h6.2M5.5 5.5l4.4 4.4M14.1 14.1l4.4 4.4M18.5 5.5l-4.4 4.4M9.9 14.1l-4.4 4.4"
            stroke="#FF4F00"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case "supabase":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M13.68 21.15c-.55.69-1.66.31-1.67-.58l-.19-11.2h8.4c1.52 0 2.37 1.76 1.42 2.95l-7.96 8.83Z"
            fill="#24B47E"
          />
          <path
            d="M10.32 2.85c.55-.69 1.66-.31 1.67.58l.11 11.2H3.78c-1.52 0-2.37-1.76-1.42-2.95l7.96-8.83Z"
            fill="#3ECF8E"
          />
        </svg>
      );
    case "cloudflare":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M16.95 16.5H6.15a3.15 3.15 0 0 1-.4-6.28 4.95 4.95 0 0 1 9.52-1.26 3.55 3.55 0 0 1 4.86 3.3 3.25 3.25 0 0 1-3.18 4.24Z"
            fill="#F38020"
          />
          <path d="M17.2 11.9a2.85 2.85 0 0 1 3.7 2.72c0 1.04-.84 1.88-1.88 1.88h-2.9a2.6 2.6 0 0 1 1.08-4.6Z" fill="#FAAE40" />
        </svg>
      );
    case "vercel":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 4 21.5 20h-19L12 4Z" />
        </svg>
      );
    case "neon":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="4" fill="#00E599" />
          <path d="M8.2 16.2V7.8l7.6 8.4V7.8" stroke="#0B1215" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "postgres":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="oc-mcp-mark--postgres" aria-hidden="true">
          <path
            d="M16.9 5.2c-1.3-.9-3-1.2-4.6-.7-1.6-.6-3.7-.3-5.1 1-1.9 1.7-2.2 4.8-1.2 7.2.6 1.5 1.8 2.6 3.2 2.9v2.3c0 1.1.9 1.9 2 1.9 1 0 1.8-.7 1.9-1.7l.2-1.4c.5.1 1.1.1 1.6-.1.4 1.3 1.4 2.2 2.6 2.2 1.1 0 1.8-.8 1.8-1.8 0-.8-.5-1.3-1.1-1.4-.4-.1-.7.2-.7.6 0 .4-.2.6-.5.6-.4 0-.8-.7-.9-1.6 1.7-1.3 2.7-3.4 2.5-5.6-.1-1.3-.6-2.6-1.7-3.4Zm-6.6 5.2a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8Zm4.2 0a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8Z"
            fill="currentColor"
          />
        </svg>
      );
    case "mongodb":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12.2 2.4c-.2-.2-.5-.2-.6 0C9.4 5.2 6.8 8.3 6.8 12.6c0 3.7 2.2 6.2 4.5 7.2l.4 1.8h.7l.3-1.8c2.3-1 4.5-3.5 4.5-7.2 0-4.3-2.6-7.4-5-10.2Z"
            fill="#00ED64"
          />
          <path d="M12 2.4v19.2h.4l.3-1.8c2.3-1 4.5-3.5 4.5-7.2 0-4.3-2.6-7.4-5.2-10.2Z" fill="#00B84D" />
          <path d="M12 11.5v8.2" stroke="#00684A" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      );
    case "playwright":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M3.2 8.2c2.2-1.2 4.9-1.1 7.2-.2.4 3.4-.9 6.8-3.6 7.4-2.7.5-4.4-2.7-3.6-7.2Z"
            fill="#E2574C"
          />
          <path
            d="M9.6 6.4c3.4-1.3 7.4-.9 10.6.8.5 5.1-1.6 10.1-5.6 10.7-4 .7-6.3-4.2-5-11.5Z"
            fill="#2EAD33"
          />
          <circle cx="13" cy="10.8" r="1" fill="#FFFFFF" />
          <circle cx="16.8" cy="11.2" r="1" fill="#FFFFFF" />
          <path d="M12.7 13.7c1.1 1 2.7 1.1 4 .2" stroke="#FFFFFF" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
    case "chrome":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 2.5a9.5 9.5 0 0 1 8.33 4.95H12a4.55 4.55 0 0 0-3.94 2.28L4.9 4.35A9.47 9.47 0 0 1 12 2.5Z" fill="#EA4335" />
          <path d="M4.9 4.35 8.06 9.73a4.55 4.55 0 0 0 3.94 6.82L8.95 21A9.5 9.5 0 0 1 4.9 4.35Z" fill="#34A853" />
          <path d="M12 7.45h8.33a9.5 9.5 0 0 1-11.38 13.55l3.05-4.45a4.55 4.55 0 0 0 0-9.1Z" fill="#FBBC05" />
          <circle cx="12" cy="12" r="3.4" fill="#4285F4" stroke="#FFFFFF" strokeWidth="1.3" />
        </svg>
      );
    case "exa":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="10" fill="#1F40ED" />
          <path d="M8.4 7.8h7.4M8.4 12h5.8M8.4 16.2h7.4M8.4 7.8v8.4" stroke="#FFFFFF" strokeWidth="2.1" strokeLinecap="round" />
        </svg>
      );
    case "firecrawl":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12.6 2.8c.5 3-1.4 4.8-2.4 6.2-.9 1.2-1.2 2.1-1.1 3.1.9-.6 1.5-1.5 1.8-2.5 1.7 1.3 2.8 3.2 2.8 5.2 0 1.4-.5 2.7-1.4 3.6 3.2-.6 5.6-3.3 5.6-6.8 0-3.7-2.4-6.7-5.3-8.8Z"
            fill="#FF4D00"
          />
          <path
            d="M11.6 20.6c-3.3 0-5.8-2.4-5.8-5.7 0-2.6 1.6-4.7 3.4-6.4-.2 1.8.6 3.1 1.7 3.9-.3-1.5.2-3 1.5-4.3 2.2 1.9 3.6 4.1 3.6 6.8 0 3.2-1.9 5.7-4.4 5.7Z"
            fill="#FF8800"
          />
        </svg>
      );
    case "tavily":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3v5.5M12 15.5V21M3 12h5.5M15.5 12H21" stroke="#2563EB" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M5.8 5.8 9.7 9.7" stroke="#F59E0B" strokeWidth="2.3" strokeLinecap="round" />
          <path d="M14.3 14.3 18.2 18.2" stroke="#EF4444" strokeWidth="2.3" strokeLinecap="round" />
          <circle cx="12" cy="12" r="2.6" fill="#2563EB" />
        </svg>
      );
    case "brave":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 2.5 5 5.4l1.1 7.6 5.9 8.5 5.9-8.5L19 5.4 12 2.5Z" fill="#FB542B" />
          <path d="M12 6.8 8.3 8.8l.8 4.4 2.9 3.6 2.9-3.6.8-4.4L12 6.8Z" fill="#FFFFFF" />
          <path d="M10.1 10.6 12 12l1.9-1.4-.5 2.4-1.4 1.3-1.4-1.3-.5-2.4Z" fill="#FB542B" />
        </svg>
      );
    case "fetch":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8.5" stroke="#0284C7" strokeWidth="1.9" />
          <ellipse cx="12" cy="12" rx="4" ry="8.5" stroke="#0284C7" strokeWidth="1.6" />
          <path d="M4 12h16M12 8.2v7.6m0 0-2.4-2.4M12 15.8l2.4-2.4" stroke="#0EA5E9" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "amap":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3.2 4.6 19.6l7.4-3.7 7.4 3.7L12 3.2Z" fill="#1677FF" />
          <path d="M12 3.2v12.7l7.4 3.7L12 3.2Z" fill="#00B8FF" />
        </svg>
      );
    case "stripe":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="10" fill="#635BFF" />
          <path
            d="M11.35 9.85c0-.66.55-.94 1.46-.94 1.3 0 2.94.4 4.24 1.1V6.18A11.3 11.3 0 0 0 12.8 5.4c-3.47 0-5.78 1.81-5.78 4.84 0 4.72 6.5 3.97 6.5 6 0 .78-.68 1.04-1.63 1.04-1.41 0-3.22-.58-4.64-1.36v3.87c1.58.68 3.18.97 4.64.97 3.56 0 6.01-1.76 6.01-4.83-.01-5.09-6.55-4.18-6.55-6.08Z"
            fill="#FFFFFF"
          />
        </svg>
      );
    case "paypal":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M7.6 19.5H4.9a.55.55 0 0 1-.54-.64l2.1-13.3a.8.8 0 0 1 .79-.67h5.35c2.95 0 4.62 1.32 4.22 4.02-.45 3.05-2.66 4.5-5.72 4.5H9.25l-.95 5.47a.7.7 0 0 1-.7.62Z" fill="#003087" />
          <path d="M10.7 20.6H8.3a.5.5 0 0 1-.5-.58l1.68-10.6a.75.75 0 0 1 .74-.63h4.32c2.55 0 4.05 1.15 3.7 3.52-.39 2.66-2.25 3.95-4.96 3.95h-1.4l-.68 3.82a.62.62 0 0 1-.5.52Z" fill="#009CDE" />
        </svg>
      );
    case "posthog":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="13.5" width="4.4" height="6.5" rx="1.2" fill="#1D4AFF" />
          <rect x="9.8" y="9" width="4.4" height="11" rx="1.2" fill="#F54E00" />
          <rect x="15.6" y="4.5" width="4.4" height="15.5" rx="1.2" fill="#F9BD2B" />
        </svg>
      );
    case "huggingface":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" fill="#FFD21E" />
          <circle cx="8.8" cy="10.2" r="1.25" fill="#1B1E22" />
          <circle cx="15.2" cy="10.2" r="1.25" fill="#1B1E22" />
          <path d="M8.5 14.2c1 1.6 2.2 2.3 3.5 2.3s2.5-.7 3.5-2.3" stroke="#1B1E22" strokeWidth="1.7" strokeLinecap="round" />
          <circle cx="6.2" cy="12.8" r="1.4" fill="#FF9D00" opacity=".75" />
          <circle cx="17.8" cy="12.8" r="1.4" fill="#FF9D00" opacity=".75" />
        </svg>
      );
    case "sequential-thinking":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="6.5" cy="7" r="2.4" fill="var(--oc-brand-orange, #FF6A4A)" />
          <circle cx="17.5" cy="7" r="2.2" fill="currentColor" opacity=".82" />
          <circle cx="12" cy="17.2" r="2.4" fill="currentColor" />
          <path d="M8.9 7h6.4M7.7 9.1l3.1 6M16.3 9.1l-3.1 6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" opacity=".75" />
        </svg>
      );
    case "filesystem":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M3.5 7.2A2.2 2.2 0 0 1 5.7 5h3.7c.6 0 1.15.28 1.5.75l1 1.35h6.4a2.2 2.2 0 0 1 2.2 2.2v7.5a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2V7.2Z"
            fill="var(--oc-file-steel, #586F90)"
          />
          <path d="M7.5 12.2h9M7.5 15.2h5.8" stroke="#FFFFFF" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "memory":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="2.7" fill="var(--oc-running, #6644B3)" />
          <circle cx="6.2" cy="7.2" r="2" fill="var(--oc-running, #6644B3)" opacity=".75" />
          <circle cx="17.8" cy="7.2" r="2" fill="var(--oc-running, #6644B3)" opacity=".75" />
          <circle cx="6.2" cy="17" r="2" fill="var(--oc-running, #6644B3)" opacity=".75" />
          <circle cx="17.8" cy="17" r="2" fill="var(--oc-running, #6644B3)" opacity=".75" />
          <path d="m7.9 8.5 2.3 1.9m5.9-1.9-2.3 1.9m-5.9 5.3 2.3-1.9m5.9 1.9-2.3-1.9" stroke="var(--oc-running, #6644B3)" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "docker":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M5.5 9.5h2.2v2.2H5.5V9.5Zm2.8 0h2.2v2.2H8.3V9.5Zm2.8 0h2.2v2.2h-2.2V9.5Zm2.8 0h2.2v2.2h-2.2V9.5Zm-5.6-2.7h2.2V9H8.3V6.8Zm2.8 0h2.2V9h-2.2V6.8Z" fill="#2496ED" />
          <path d="M3 12.6h14.5c1.3 0 2.5-.5 3.2-1.5.4 1.1.3 2.4-.5 3.4-1.4 2.7-4.5 4.3-8.4 4.3C6.8 18.8 3.2 16.4 3 12.6Z" fill="#2496ED" />
        </svg>
      );
    case "redis":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="m12 4.5 8.5 3.9L12 12.3 3.5 8.4 12 4.5Z" fill="#EF4444" />
          <path d="m3.5 11.7 8.5 3.9 8.5-3.9v2.4L12 18l-8.5-3.9v-2.4Z" fill="#DC382D" />
          <path d="m3.5 15.1 8.5 3.9 8.5-3.9v2.2L12 21.2l-8.5-3.9v-2.2Z" fill="#B91C1C" />
        </svg>
      );
    case "sqlite":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M18.6 3.5c-4.5 1.4-8.4 5.4-10.3 10.6L6 20.5l2.5-1.2c4.4-2.1 8.5-6.6 10.1-15.8Z" fill="#0F80CC" />
          <path d="M6.8 19.8 16.6 6.2" stroke="#E0F2FE" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case "google-drive":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M8.8 4.2h6.4l6 10.4h-6.4L8.8 4.2Z" fill="#FBBC05" />
          <path d="M8.8 4.2 2.8 14.6l3.2 5.4 6-10.4-3.2-5.4Z" fill="#34A853" />
          <path d="M6 20h12l3.2-5.4H9.2L6 20Z" fill="#4285F4" />
        </svg>
      );
    case "obsidian":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="m14.8 3.2-6.6 4-2.6 8.3 5.2 5.3 6.2-3.1 1.6-7.6-3.8-6.9Z" fill="#7C3AED" />
          <path d="m14.8 3.2-3.4 9.5 5.6 5 1.6-7.6-3.8-6.9Z" fill="#A855F7" />
        </svg>
      );
    case "discord":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M18.9 5.9a15 15 0 0 0-3.7-1.15l-.44.9a13.7 13.7 0 0 0-5.52 0l-.44-.9A15 15 0 0 0 5.1 5.9C2.76 9.4 2.13 12.82 2.45 16.2a15.2 15.2 0 0 0 4.55 2.3l.98-1.58a9.8 9.8 0 0 1-1.54-.74l.38-.3a10.6 10.6 0 0 0 10.36 0l.38.3c-.49.29-1 .54-1.54.74l.98 1.58a15.2 15.2 0 0 0 4.55-2.3c.38-3.92-.64-7.3-2.65-10.3ZM8.95 14.1c-.88 0-1.6-.8-1.6-1.78s.7-1.78 1.6-1.78c.9 0 1.62.8 1.6 1.78 0 .98-.7 1.78-1.6 1.78Zm6.1 0c-.88 0-1.6-.8-1.6-1.78s.7-1.78 1.6-1.78c.9 0 1.62.8 1.6 1.78 0 .98-.7 1.78-1.6 1.78Z"
            fill="#5865F2"
          />
        </svg>
      );
    default:
      // Official Model Context Protocol geometric mark in Orica ink + warm orange dot
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5.2 13.8 12.4 6.6a3.1 3.1 0 0 1 4.4 4.4l-5.7 5.7" />
          <path d="M8.8 17.4 16 10.2a3.1 3.1 0 1 1 4.4 4.4l-4.2 4.2" />
          <circle cx="6.2" cy="17.8" r="1.6" fill="var(--oc-brand-orange, #FF6A4A)" stroke="none" />
        </svg>
      );
  }
}

export interface McpBrandIconProps {
  brand?: string | null;
  id?: string | null;
  name?: string | null;
  url?: string | null;
  args?: readonly string[] | null;
  packageName?: string | null;
  size?: number;
  className?: string;
}

/** Circular authentic brand icon for mainstream MCP services, styled to Orica's color system. */
export function McpBrandIcon({
  brand,
  id,
  name,
  url,
  args,
  packageName,
  size = 40,
  className = ""
}: McpBrandIconProps) {
  const resolved = resolveMcpBrandId({ brand, id, name, url, args, packageName });
  const glyphSize = Math.max(12, Math.round(size * 0.56));
  return (
    <span
      aria-hidden="true"
      data-mcp-brand={resolved}
      data-mcp-shape="circle"
      className={`oc-mcp-icon ${className}`.trim()}
      style={{ width: size, height: size }}
    >
      <BrandGlyph brand={resolved} size={glyphSize} />
    </span>
  );
}
