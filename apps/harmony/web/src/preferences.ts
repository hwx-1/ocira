import { invoke } from "./bridge";

export default {
  getItem: (key: string) => invoke<string | null>("prefs.get", { key }),
  setItem: (key: string, value: string) => invoke("prefs.set", { key, value }),
  removeItem: (key: string) => invoke("prefs.remove", { key })
};
