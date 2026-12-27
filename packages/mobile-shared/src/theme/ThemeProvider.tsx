import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Appearance, Platform, useColorScheme } from "react-native";
import { prefs } from "../lib/storage";
import { darkTheme, lightTheme, type Theme } from "./tokens";

export type ThemePreference = "system" | "light" | "dark";

interface ThemeContextValue {
  theme: Theme;
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const PREF_KEY = "theme-mode";

const day: Theme = Platform.OS !== "ios" ? lightTheme : {
  ...lightTheme, bg: "#F5F5FB", bgGlass: "#F5F5FB", bgSidebar: "#F5F5FB", bgSubtle: "#EAEAF3",
  bgElevated: "#FFFFFF", text: "#191932", accent: "#5048D6", accentSoft: "#EAE9FF",
  textSecondary: "#56566F", textTertiary: "#6C6C81", border: "#DEDFE9",
  userBubble: "#514ADA", userBubbleText: "#FFFFFF", userBubbleBorder: "#514ADA"
};
const night: Theme = Platform.OS !== "ios" ? darkTheme : {
  ...darkTheme, bg: "#0E0E19", bgSidebar: "#131320", bgGlass: "#0E0E19", bgElevated: "#1D1D2E",
  bgSubtle: "#262638", accent: "#BDBAFF", text: "#F9F9FF", accentSoft: "#343255",
  userBubble: "#504AB2", userBubbleBorder: "#504AB2", userBubbleText: "#FFFFFF"
};

export function ThemeProvider({ children }: { children: ReactNode }) {
  const systemScheme = useColorScheme();
  const [preference, setPreferenceState] = useState<ThemePreference>("system");

  useEffect(() => {
    void prefs.get<ThemePreference>(PREF_KEY, "system").then(setPreferenceState);
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    void prefs.set(PREF_KEY, next);
  }, []);

  useEffect(() => {
    if (Platform.OS === "ios") Appearance.setColorScheme(preference === "system" ? "auto" : preference);
  }, [preference]);

  const theme = useMemo(() => {
    const mode = preference === "system" ? (systemScheme === "dark" ? "dark" : "light") : preference;
    return mode === "dark" ? night : day;
  }, [preference, systemScheme]);

  const value = useMemo(() => ({ theme, preference, setPreference }), [theme, preference, setPreference]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme 必须在 ThemeProvider 内使用");
  return value;
}
