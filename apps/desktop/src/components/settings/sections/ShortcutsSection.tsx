import React, { useEffect, useState } from "react";
import { RotateCcw, Search } from "lucide-react";
import { t, useI18n } from "../../../lib/i18n";
import {
  SHORTCUT_COMMANDS,
  bindingOf,
  canBindShortcut,
  findConflicts,
  formatKeys,
  overrides,
  resetBindings,
  sameShortcut,
  setBinding,
  subscribeShortcuts,
  type ShortcutScope
} from "../../../lib/shortcuts";
import { SettingsConfirmDialog } from "../SettingsConfirmDialog";
import { Button, Card, KeyRecorder, Note, Row, SectionDescription, Segmented, TextInput } from "../primitives";

const SCOPES: ShortcutScope[] = ["global", "editor", "workspace"];

/** 键盘快捷键：搜索 / 重绑定 / 同作用域冲突检测 / 全部恢复默认 */
export function ShortcutsSection() {
  const { lang } = useI18n();
  const [, force] = useState(0);
  const [query, setQuery] = useState("");
  const [searchBy, setSearchBy] = useState<"name" | "keys">("name");
  const [recording, setRecording] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ id: string; keys: string } | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [searchRecording, setSearchRecording] = useState(false);
  const [resetArmed, setResetArmed] = useState(false);

  useEffect(() => subscribeShortcuts(() => force((n) => n + 1)), []);

  const keyword = query.trim().toLowerCase();
  const visible = SHORTCUT_COMMANDS.filter((cmd) => {
    if (!keyword) return true;
    return searchBy === "keys"
      ? sameShortcut(bindingOf(cmd.id), query)
      : t(cmd.titleKey).toLowerCase().includes(keyword) || cmd.id.toLowerCase().includes(keyword);
  });

  const capture = (id: string, keys: string) => {
    setInvalid(!canBindShortcut(keys));
    if (!canBindShortcut(keys)) {
      setConflict(null);
      return;
    }
    setRecording(null);
    const clashes = findConflicts(id, keys);
    if (clashes.length > 0) {
      setConflict({ id: clashes[0].id, keys });
      return;
    }
    setConflict(null);
    setBinding(id, keys);
  };

  return (
    <div>
      <SectionDescription desc={t("shortcuts.desc")} />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-48">
          {searchBy === "name" ? (
            <>
              <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint" />
              <TextInput
                className="pl-7"
                value={query}
                aria-label={t("shortcuts.search")}
                placeholder={t("shortcuts.search")}
                onChange={(e) => setQuery(e.target.value)}
              />
            </>
          ) : searchRecording ? (
            <KeyRecorder onCapture={(keys) => {
              setQuery(keys);
              setSearchRecording(false);
            }} onCancel={() => setSearchRecording(false)} />
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => { setRecording(null); setSearchRecording(true); }}>{query ? formatKeys(query) : t("shortcuts.record")}</Button>
              {query && <Button onClick={() => setQuery("")}>{t("shortcuts.clear")}</Button>}
            </div>
          )}
        </div>
        <Segmented
          value={searchBy}
          options={[["name", t("shortcuts.searchByName")], ["keys", t("shortcuts.searchByKeys")]]}
          onChange={(mode) => {
            setSearchBy(mode);
            setQuery("");
            setRecording(null);
            setSearchRecording(false);
            setConflict(null);
            setInvalid(false);
          }}
        />
        <Button disabled={Object.keys(overrides()).length === 0} onClick={() => setResetArmed(true)}>
          <RotateCcw size={13} />{t("shortcuts.resetAll")}
        </Button>
      </div>

      <SettingsConfirmDialog
        open={resetArmed}
        tone="danger"
        title={t("shortcuts.resetAll")}
        description={lang === "zh"
          ? "将清除所有自定义快捷键并恢复为默认绑定。"
          : "This will clear all custom shortcuts and restore the default bindings."}
        confirmLabel={t("shortcuts.resetAllConfirm")}
        onCancel={() => setResetArmed(false)}
        onConfirm={() => {
          resetBindings();
          setConflict(null);
          setInvalid(false);
          setRecording(null);
          setSearchRecording(false);
          setResetArmed(false);
        }}
      />

      {invalid && <Note tone="err">{t("shortcuts.invalidBinding")}</Note>}
      {conflict && (
        <Note tone="err">
          {t("shortcuts.conflict", { name: t(SHORTCUT_COMMANDS.find((c) => c.id === conflict.id)?.titleKey ?? conflict.id) })}
          {" "}{formatKeys(conflict.keys)}
        </Note>
      )}

      {SCOPES.map((scope) => {
        const rows = visible.filter((cmd) => cmd.scope === scope);
        if (rows.length === 0) return null;
        return (
          <Card key={scope} title={t(`shortcuts.scope.${scope}`)}>
            {rows.map((cmd) => {
              const keys = bindingOf(cmd.id);
              return (
                <Row key={cmd.id} label={t(cmd.titleKey)} desc={cmd.rebindable ? undefined : t("shortcuts.fixed")}>
                  {recording === cmd.id ? (
                    <KeyRecorder onCapture={(next) => capture(cmd.id, next)} onCancel={() => { setRecording(null); setInvalid(false); }} />
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      {cmd.rebindable ? (
                        <button type="button" className="settings-key" title={t("common.edit")} aria-label={`${t("common.edit")} · ${t(cmd.titleKey)} · ${formatKeys(keys)}`}
                          onClick={() => { setRecording(cmd.id); setSearchRecording(false); setConflict(null); setInvalid(false); }}>
                          <kbd>{formatKeys(keys)}</kbd>
                        </button>
                      ) : <kbd className="settings-key">{formatKeys(keys)}</kbd>}
                      {cmd.rebindable && (
                        <>
                          <Button disabled={sameShortcut(keys, cmd.defaultKeys)} onClick={() => {
                            const clashes = findConflicts(cmd.id, cmd.defaultKeys);
                            if (clashes.length) setConflict({ id: clashes[0].id, keys: cmd.defaultKeys });
                            else { setConflict(null); setBinding(cmd.id, null); }
                          }}>{t("common.reset")}</Button>
                          <Button disabled={!keys} onClick={() => {
                            setConflict(null);
                            setBinding(cmd.id, "");
                          }}>{t("shortcuts.clear")}</Button>
                        </>
                      )}
                    </div>
                  )}
                </Row>
              );
            })}
          </Card>
        );
      })}
      {visible.length === 0 && <Note>{t("shortcuts.noMatches")}</Note>}
    </div>
  );
}
