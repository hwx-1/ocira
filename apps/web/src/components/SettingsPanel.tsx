"use client";

import { useEffect, useState } from "react";
import { Monitor } from "lucide-react";
import type { FontSizePref, WebPrefs } from "@/lib/prefs";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

interface SettingsPanelProps {
  prefs: WebPrefs;
  onSavePrefs: (prefs: WebPrefs) => void;
}

const FONT_SIZES: { value: FontSizePref; label: string }[] = [
  { value: "s", label: "紧凑" },
  { value: "m", label: "标准" },
  { value: "l", label: "宽松" }
];

/** 个人设置：昵称 + 界面字号 */
export function SettingsPanel({ prefs, onSavePrefs }: SettingsPanelProps) {
  const [nickname, setNickname] = useState(prefs.nickname);

  useEffect(() => {
    setNickname(prefs.nickname);
  }, [prefs.nickname]);

  return (
    <div className="mx-auto max-w-3xl space-y-4 px-4 py-6">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Monitor className="h-4 w-4" />
            个人偏好
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="pref-nickname" className="text-caption font-medium">
              昵称
            </label>
            <div className="flex gap-2">
              <Input
                id="pref-nickname"
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
                placeholder="用于工作台显示，可留空"
                className="max-w-xs"
              />
              <Button size="sm" variant="secondary" onClick={() => onSavePrefs({ ...prefs, nickname: nickname.trim() })}>
                保存
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="block text-caption font-medium">界面字号</span>
            <div className="flex gap-2">
              {FONT_SIZES.map((s) => (
                <Button
                  key={s.value}
                  size="sm"
                  variant={prefs.fontSize === s.value ? "default" : "secondary"}
                  onClick={() => onSavePrefs({ ...prefs, fontSize: s.value })}
                >
                  {s.label}
                </Button>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
