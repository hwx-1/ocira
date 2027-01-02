import type { SectionId } from "./registry";

export const OPEN_SETTINGS_EVENT = "myagent:open-settings";
export interface OpenSettingsDetail {
  section?: SectionId;
  tab?: string;
  presetId?: string;
}

/** Keep navigation events independent of loading the settings UI. */
export function openSettings(section?: SectionId, options?: { tab?: string; presetId?: string }) {
  window.dispatchEvent(
    new CustomEvent<OpenSettingsDetail>(OPEN_SETTINGS_EVENT, {
      detail: { section, ...(options?.tab ? { tab: options.tab } : {}), ...(options?.presetId ? { presetId: options.presetId } : {}) }
    })
  );
}
