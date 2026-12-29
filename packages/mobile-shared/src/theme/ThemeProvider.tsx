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
    return mode === "dark" ? darkTheme : lightTheme;
  }, [preference, systemScheme]);

  const value = useMemo(() => ({ theme, preference, setPreference }), [theme, preference, setPreference]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme 必须在 ThemeProvider 内使用");
  return value;
}
