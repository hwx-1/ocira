import { Settings2, Sparkles } from "lucide-react";
import type { LogicalModel, TaskModelOption } from "@myagent/protocol-sdk";
import { MODEL_GROUPS, modelUnavailableReason, taskModelName } from "../lib/task-models";
import { ModelIcon } from "./ModelIcon";
import { MenuItem, Picker } from "./Picker";

export function TaskModelIcon({ model, size = 15 }: { model: TaskModelOption; size?: number }) {
  const fallback = model.source === "byok" ? "byok" : model.source === "official" || model.source === "platform" ? "cloud" : "lm-studio";
  return <ModelIcon name={model.upstreamModelIds?.[0] || model.actualModelName || model.displayName}
    size={size} fallback={fallback} />;
}

/** 任务与编辑器共用紧凑菜单。模型说明和计费只在管理面板展示。 */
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
  const icon = selected ? <TaskModelIcon model={selected} size={14} /> :
    modelId ? <ModelIcon name={label} size={14} /> : <Sparkles size={14} />;
  return (
    <Picker icon={icon} label={label} alignRight menuClassName="min-w-[258px]" title={title}>
      {(close) => {
        const select = (id: string) => { onChange(id); close(); };
        return (
          <>
            <MenuItem primary="Auto" icon={<Sparkles size={15} />} hint={autoIssue}
              disabled={Boolean(autoIssue)} selected={!modelId} onClick={() => select("")} />
            {taskModels === null ? models.map((model) => (
              <MenuItem key={model.id} primary={model.displayName} icon={<ModelIcon name={model.displayName} />}
                selected={model.id === modelId} onClick={() => select(model.id)} />
            )) : MODEL_GROUPS.map(({ source, label: group }) => {
              const entries = taskModels.filter((model) => model.source === source);
              return entries.length ? (
                <div role="group" aria-label={group} key={source} className="mt-1.5 pt-1">
                  {entries.map((model) => {
                    const reason = modelUnavailableReason(model, hasImages);
                    const name = taskModelName(model);
                    return <MenuItem key={model.id} primary={name} icon={<TaskModelIcon model={model} />}
                      hint={[name, group, reason].filter(Boolean).join(" · ")}
                      selected={model.id === modelId} disabled={Boolean(reason)} onClick={() => select(model.id)} />;
                  })}
                </div>
              ) : null;
            })}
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
