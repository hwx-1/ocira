import { Settings2, Sparkles } from "lucide-react";
import type { LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import { groupTaskModels, modelUnavailableReason, splitLegacyPlatformDisplay, taskModelName } from "../lib/task-models";
import { ModelIcon, ProviderBrandIcon } from "./ModelIcon";
import { MenuItem, Picker } from "./Picker";

export function TaskModelIcon({ model, size = 15 }: { model: TaskModelOption; size?: number }) {
  const fallback = model.source === "byok" ? "byok" : model.source === "official" || model.source === "platform" ? "cloud" : "lm-studio";
  return (
    <ModelIcon
      name={model.upstreamModelIds?.[0] || model.actualModelName || model.displayName}
      baseUrl={model.personal?.baseUrl}
      providerType={model.personal?.providerType}
      size={size}
      fallback={fallback}
    />
  );
}

/** 任务与编辑器共用紧凑菜单：按平台（账号）分组展示，组内直接显示纯模型名。 */
export function TaskModelPicker({ title, label, modelId, models, taskModels, hasImages = false,
  autoIssue, onChange, onManage }: {
  title: string;
  label: string;
  modelId: string;
  models: LogicalModel[];
  taskModels: TaskModelOption[] | null;
  hasImages?: boolean;
  autoIssue?: string;
  onChange: (id: string) => void;
  onManage?: () => void;
}) {
  const selected = taskModels?.find((m) => m.id === modelId);
  const displayLabel = selected ? taskModelName(selected) : splitLegacyPlatformDisplay(label).model;
  const icon = selected ? <TaskModelIcon model={selected} size={14} /> :
    modelId ? <ModelIcon name={displayLabel} size={14} /> : <Sparkles size={14} />;
  return (
    <Picker icon={icon} label={displayLabel} alignRight menuClassName="min-w-[258px]" title={title}>
      {(close) => {
        const select = (id: string) => { onChange(id); close(); };
        const grouped = taskModels !== null ? groupTaskModels(taskModels) : [];
        return (
          <>
            <MenuItem primary="Auto" icon={<Sparkles size={15} />} hint={autoIssue}
              disabled={Boolean(autoIssue)} selected={!modelId} onClick={() => select("")} />
            {taskModels === null ? models.map((model) => (
              <MenuItem key={model.id} primary={splitLegacyPlatformDisplay(model.displayName).model} icon={<ModelIcon name={model.displayName} />}
                selected={model.id === modelId} onClick={() => select(model.id)} />
            )) : grouped.map(({ key, label: group, iconId, entries }) => (
              <div role="group" aria-label={group} key={key} className="mt-1.5 border-t border-line/50 pt-1.5 first:mt-1">
                <div className="flex items-center gap-1.5 px-2.5 pb-1 text-[10.5px] font-medium text-fg-faint">
                  {iconId && <ProviderBrandIcon id={iconId} size={11} />}
                  <span className="truncate">{group}</span>
                </div>
                {entries.map((model) => {
                  const reason = modelUnavailableReason(model, hasImages);
                  const name = taskModelName(model);
                  return <MenuItem key={model.id} primary={name} icon={<TaskModelIcon model={model} />}
                    hint={[name, group, reason].filter(Boolean).join(" · ")}
                    selected={model.id === modelId} disabled={Boolean(reason)} onClick={() => select(model.id)} />;
                })}
              </div>
            ))}
            {onManage && (
              <div className="sticky -bottom-1.5 mt-1.5 bg-surface pt-1 pb-0.5">
                <MenuItem primary="管理模型" icon={<Settings2 size={15} />} onClick={() => { close(); onManage(); }} />
              </div>
            )}
          </>
        );
      }}
    </Picker>
  );
}
