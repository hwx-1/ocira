import React, { useEffect, useState } from "react";
import { RotateCcw, Search } from "lucide-react";
import { t, useI18n } from "../../../lib/i18n";
import {
  SHORTCUT_COMMANDS,
  bindingOf,
  findConflicts,
  formatKeys,
  resetBindings,
  setBinding,
  subscribeShortcuts,
  type ShortcutScope
} from "../../../lib/shortcuts";
import { Button, Card, Note, Row, SectionHeader, TextInput } from "../primitives";
import { KeyRecorder } from "../primitives";

const SCOPES: ShortcutScope[] = ["global", "editor", "workspace"];

/** 键盘快捷键：搜索 / 重绑定 / 同作用域冲突检测 / 全部恢复默认 */
export function ShortcutsSection() {
  useI18n();
  const [, force] = useState(0);
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ id: string; keys: string } | null>(null);

  useEffect(() => subscribeShortcuts(() => force((n) => n + 1)), []);

  const keyword = query.trim().toLowerCase();
  const visible = SHORTCUT_COMMANDS.filter((cmd) => !keyword || t(cmd.titleKey).toLowerCase().includes(keyword) || cmd.id.includes(keyword));

  const capture = (id: string, keys: string) => {
    setRecording(null);
    const clashes = findConflicts(id, keys);
    if (clashes.length > 0) {
      setConflict({ id, keys });
      return;
    }
    setConflict(null);
    setBinding(id, keys);
  };

  return (
    <div>
      <SectionHeader title={t("shortcuts.title")} desc={t("shortcuts.desc")} />

      <div className="mb-4 flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint" />
          <TextInput
            className="pl-7"
            value={query}
            placeholder={t("shortcuts.search")}
            onChange={(e) => setQuery(e.target.value)}
          />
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
          ：{formatKeys(conflict.keys)}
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
                          <Button onClick={() => setBinding(cmd.id, null)}>{t("common.reset")}</Button>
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
    </div>
  );
}
