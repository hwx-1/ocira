import type { SectionId } from "./registry";

export const OPEN_SETTINGS_EVENT = "myagent:open-settings";
export interface OpenSettingsDetail { section?: SectionId }

/** Keep navigation events independent of loading the settings UI. */
export function openSettings(section?: SectionId) {
  window.dispatchEvent(new CustomEvent<OpenSettingsDetail>(OPEN_SETTINGS_EVENT, { detail: { section } }));
}
