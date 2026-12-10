import React from "react";
import { t, useI18n } from "../../../lib/i18n";
import { BUILTIN_PETS, CUSTOM_PET_ID, petGlyph } from "../../../lib/pets";
import { bindingOf, formatKeys } from "../../../lib/shortcuts";
import { useSettings } from "../context";
import { Card, Note, Row, SectionHeader, Switch, TextInput } from "../primitives";

/** 宠物：8 个内置 + 自定义（emoji / 短文本），显示开关与快捷键在注册表里 */
export function PetsSection() {
  useI18n();
  const { prefs, updatePrefs } = useSettings();

  return (
    <div>
      <SectionHeader title={t("pets.title")} desc={t("pets.desc")} />

      <Card title={t("pets.show")}>
        <Row label={t("pets.show")}>
          <Switch checked={prefs.petVisible} onChange={(petVisible) => updatePrefs({ petVisible })} />
        </Row>
        <Row label={t("pets.builtin")} stacked>
          <div className="grid grid-cols-4 gap-2">
            {BUILTIN_PETS.map((pet) => (
              <button
                key={pet.id}
                type="button"
                className={`flex flex-col items-center gap-1 rounded-lg border py-2.5 text-xs ${
                  prefs.petId === pet.id
                    ? "border-amber-border bg-active text-fg"
                    : "border-line bg-surface text-fg-muted hover:bg-hover"
                }`}
                onClick={() => updatePrefs({ petId: pet.id })}
              >
                <span className="text-xl leading-none">{pet.emoji}</span>
                <span>{pet.name}</span>
              </button>
            ))}
          </div>
        </Row>
        <Row label={t("pets.custom")} desc={t("pets.customDesc")}>
          <div className="flex items-center gap-2">
            <span className="text-lg leading-none">{petGlyph(CUSTOM_PET_ID, prefs.petCustom)}</span>
            <TextInput
              className="w-[120px]"
              value={prefs.petCustom}
              maxLength={4}
              onChange={(e) => updatePrefs({ petCustom: e.target.value, petId: CUSTOM_PET_ID })}
            />
          </div>
        </Row>
        <Note>{t("pets.toggleShortcut", { keys: formatKeys(bindingOf("app.togglePet")) })}</Note>
      </Card>
    </div>
  );
}
