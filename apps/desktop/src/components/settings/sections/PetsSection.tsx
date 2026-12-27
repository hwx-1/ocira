import { ChevronRight, CircleCheck, Smile } from "lucide-react";
import React, { useEffect, useState } from "react";
import { t, useI18n } from "../../../lib/i18n";
import { BUILTIN_PETS, CUSTOM_PET_ID, petGlyph } from "../../../lib/pets";
import { bindingOf, formatKeys, subscribeShortcuts } from "../../../lib/shortcuts";
import { useSettings } from "../context";
import { Card, Row, SectionDescription, Switch, TextInput } from "../primitives";

/** 宠物：8 个内置 + 自定义（emoji / 短文本），显示开关与快捷键在注册表里 */
export function PetsSection() {
  useI18n();
  const { prefs, updatePrefs, onNavigate } = useSettings();
  const [keys, setKeys] = useState(() => bindingOf("app.togglePet"));
  useEffect(() => subscribeShortcuts(() => setKeys(bindingOf("app.togglePet"))), []);

  return (
    <div>
      <SectionDescription desc={t("pets.desc")} />

      <Card>
        <Row label={<span className="inline-flex items-center gap-3"><Smile size={19} aria-hidden />{t("pets.show")}</span>}>
          <Switch label={t("pets.show")} checked={prefs.petVisible} onChange={(petVisible) => updatePrefs({ petVisible })} />
        </Row>
      </Card>
      <Card title={t("pets.builtin")} plain>
        <div className="settings-pets">
          {BUILTIN_PETS.map((pet) => (
            <button
              key={pet.id}
              type="button"
              aria-pressed={prefs.petId === pet.id}
              onClick={() => updatePrefs({ petId: pet.id })}
            >
              {prefs.petId === pet.id && <CircleCheck size={17} aria-hidden />}
              <span aria-hidden className="text-4xl leading-none">{pet.emoji}</span>
              <span>{pet.name}</span>
            </button>
          ))}
        </div>
      </Card>
      <Card title={t("pets.preferences")} right={
        <button type="button" className="settings-link" onClick={() => onNavigate("shortcuts")}>{t("shortcuts.title")}<ChevronRight size={15} /></button>
      }>
        <Row label={t("pets.custom")} desc={t("pets.customDesc")}>
          <div className="flex items-center gap-2">
            <span className="text-lg leading-none">{petGlyph(CUSTOM_PET_ID, prefs.petCustom)}</span>
            <TextInput
              className="w-[120px]"
              aria-label={t("pets.custom")}
              value={prefs.petCustom}
              maxLength={4}
              onChange={(e) => updatePrefs({ petCustom: e.target.value, petId: CUSTOM_PET_ID })}
            />
          </div>
        </Row>
        <Row label={t("shortcuts.app.togglePet")}><kbd className="settings-key">{formatKeys(keys)}</kbd></Row>
      </Card>
    </div>
  );
}
