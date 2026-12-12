import React, { useEffect, useState } from "react";
import { RotateCcw, Search } from "lucide-react";
import { t, useI18n } from "../../../lib/i18n";
import {
  SHORTCUT_COMMANDS,
  bindingOf,
  findConflicts,
  formatKeys,
  resetBindings,
  sameShortcut,
  setBinding,
  subscribeShortcuts,
  type ShortcutScope
} from "../../../lib/shortcuts";
import { Button, Card, KeyRecorder, Note, Row, SectionHeader, Segmented, TextInput } from "../primitives";

const SCOPES: ShortcutScope[] = ["global", "editor", "workspace"];

/** 键盘快捷键：搜索 / 重绑定 / 同作用域冲突检测 / 全部恢复默认 */
export function ShortcutsSection() {
  useI18n();
  const [, force] = useState(0);
  const [query, setQuery] = useState("");
  const [searchBy, setSearchBy] = useState<"name" | "keys">("name");
  const [recording, setRecording] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ id: string; keys: string } | null>(null);

  useEffect(() => subscribeShortcuts(() => force((n) => n + 1)), []);

  const keyword = query.trim().toLowerCase();
  const visible = SHORTCUT_COMMANDS.filter((cmd) => {
    if (!keyword) return true;
    return searchBy === "keys"
      ? sameShortcut(bindingOf(cmd.id), query)
      : t(cmd.titleKey).toLowerCase().includes(keyword) || cmd.id.toLowerCase().includes(keyword);
  });

  const capture = (id: string, keys: string) => {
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
      <SectionHeader title={t("shortcuts.title")} desc={t("shortcuts.desc")} />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Segmented
          value={searchBy}
          options={[["name", t("shortcuts.searchByName")], ["keys", t("shortcuts.searchByKeys")]]}
          onChange={(mode) => {
            setSearchBy(mode);
            setQuery("");
            setRecording(null);
          }}
        />
        <div className="relative min-w-0 flex-1">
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
          ) : (
            <KeyRecorder
              label={query ? formatKeys(query) : t("shortcuts.record")}
              onCapture={setQuery}
              onCancel={() => setQuery("")}
            />
          )}
        </div>
        <Button
          onClick={() => {
            resetBindings();
            setConflict(null);
          }}
        >
          <RotateCcw size={13} />
          {t("shortcuts.resetAll")}
        </Button>
      </div>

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
                    <KeyRecorder onCapture={(next) => capture(cmd.id, next)} onCancel={() => setRecording(null)} />
                  ) : (
                    <div className="flex items-center gap-2">
                      <kbd className="rounded border border-line bg-surface px-2 py-1 font-code text-[11.5px] text-fg">
                        {formatKeys(keys)}
                      </kbd>
                      {cmd.rebindable && (
                        <>
                          <Button onClick={() => setRecording(cmd.id)}>{t("common.edit")}</Button>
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
