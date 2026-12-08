import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: ["class"],
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        border: {
          DEFAULT: "var(--border)",
          strong: "var(--border-strong)",
        },
        input: "var(--input)",
        ring: "var(--ring)",
        background: "var(--background)",
        foreground: {
          DEFAULT: "var(--foreground)",
          secondary: "var(--foreground-secondary)",
        },
        primary: {
          DEFAULT: "var(--primary)",
          foreground: "var(--primary-foreground)",
          hover: "var(--primary-hover)",
        },
        secondary: {
          DEFAULT: "var(--secondary)",
          foreground: "var(--secondary-foreground)",
        },
        destructive: {
          DEFAULT: "var(--destructive)",
          foreground: "var(--destructive-foreground)",
        },
        muted: {
          DEFAULT: "var(--muted)",
          foreground: "var(--muted-foreground)",
        },
        accent: {
          DEFAULT: "var(--accent)",
          foreground: "var(--accent-foreground)",
        },
        card: {
          DEFAULT: "var(--card)",
          foreground: "var(--card-foreground)",
        },
        surface: "var(--surface)",
      },
      fontSize: {
        display: ["clamp(38px, 1.9rem + 2.5vw, 64px)", { lineHeight: "1.06", letterSpacing: "-0.022em" }],
        "display-sm": ["clamp(28px, 1.25rem + 1.75vw, 44px)", { lineHeight: "1.15", letterSpacing: "-0.015em" }],
        title: ["24px", { lineHeight: "32px", letterSpacing: "-0.01em" }],
        "title-sm": ["18px", { lineHeight: "26px", letterSpacing: "-0.005em" }],
        lead: ["clamp(17px, 0.95rem + 0.28vw, 20px)", { lineHeight: "1.55" }],
        body: ["14px", { lineHeight: "22px" }],
        caption: ["12px", { lineHeight: "18px" }],
      },
      borderRadius: {
        xs: "4px",
        sm: "6px",
        md: "8px",
        lg: "10px",
        xl: "12px",
        "2xl": "16px",
      },
      boxShadow: {
        popover: "0 0 0 1px rgba(0,0,0,0.05), 0 4px 12px -2px rgba(0,0,0,0.06)",
        dialog: "0 0 0 1px rgba(0,0,0,0.05), 0 16px 40px -12px rgba(0,0,0,0.12)",
        preview: "0 0 0 1px rgba(0,0,0,0.04), 0 24px 64px -24px rgba(0,0,0,0.14)",
      },
    },
  },
  plugins: [],
};
export default config;
// evose-light theme
