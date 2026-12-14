import { useRouter } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { Check, QrCode, Send } from "lucide-react-native";
import { ensureUploadedImages, type PickedImage } from "../lib/attachments";
import { prefs } from "../lib/storage";
import { useRemote } from "../state/remote";
import { useTheme } from "../theme/ThemeProvider";
import { pressScale, spacing, typeScale } from "../theme/tokens";
import { AttachmentPicker } from "./AttachmentPicker";
import { FilterChips, SectionLabel } from "./ChatChrome";
import { TaskModelPicker } from "./TaskModelPicker";
import { Banner, Button, Field, PressableScale, Sheet } from "./ui";

const LAST_TASK_MODEL_PREF = "last-task-model-id";

/** 发起新任务底部抽屉（对齐设计稿 09-new-task）：工作区单选、隔离模式、指令输入、附件与模型 */
export function NewTaskSheet({
  visible,
  onClose,
  initialWorkspace,
  initialPrompt
}: {
  visible: boolean;
  onClose: () => void;
  initialWorkspace?: string;
  initialPrompt?: string;
}) {
  const router = useRouter();
  const { theme } = useTheme();
  const { active, peerOnline, projects, taskModels, capabilities, startTask, uploadAttachment } = useRemote();

  const [workspace, setWorkspace] = useState(initialWorkspace ?? "");
  const [isolation, setIsolation] = useState<"local" | "worktree">("local");
  const [prompt, setPrompt] = useState(initialPrompt ?? "");
  const [taskModelId, setTaskModelId] = useState<string | null>(null);
  const [requirePlanApproval, setRequirePlanApproval] = useState(false);
  const [images, setImages] = useState<PickedImage[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    if (initialWorkspace) setWorkspace(initialWorkspace);
    else if (!workspace && projects.length > 0) setWorkspace(projects[0].path);
    if (initialPrompt) setPrompt(initialPrompt);
  }, [initialPrompt, initialWorkspace, projects, visible, workspace]);

  useEffect(() => {
    void prefs.get<string>(LAST_TASK_MODEL_PREF, "").then((saved) => {
      if (saved) setTaskModelId(saved);
    });
  }, []);

  useEffect(() => {
    if (!taskModelId || taskModels.length === 0) return;
    const current = taskModels.find((m) => m.id === taskModelId);
    if (!current || !current.available) {
      setTaskModelId(null);
      void prefs.set(LAST_TASK_MODEL_PREF, "");
    }
  }, [taskModelId, taskModels]);

  const chooseModel = useCallback((modelId: string | null) => {
    setTaskModelId(modelId);
    void prefs.set(LAST_TASK_MODEL_PREF, modelId ?? "");
  }, []);

  const handleDispatch = async () => {
    const text = prompt.trim();
    if (!text) return;
    if (!workspace) {
      setError("请先选择一个工作区");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const attachmentIds = await ensureUploadedImages(images, uploadAttachment, (localId, attachment) => {
        setImages((current) =>
          current.map((img) =>
            img.localId === localId ? { ...img, uploadState: "uploaded", attachment, error: undefined } : img
          )
        );
      });
      const result = await startTask({
        prompt: text,
        workspace,
        isolation,
        ...(taskModelId ? { modelChoice: { mode: "manual" as const, modelId: taskModelId } } : {}),
        attachmentIds,
        requirePlanApproval
      });
      setPrompt("");
      setImages([]);
      onClose();
      router.push({ pathname: "/task/[id]", params: { id: result.taskId } });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet visible={visible} onClose={onClose} title="发起新任务">
      <ScrollView
        contentContainerStyle={styles.body}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        {!active ? (
          <View style={styles.notReady}>
            <Text style={[styles.hint, { color: theme.textSecondary }]}>
              请先配对并连接一台桌面端，然后即可远程派发任务。
            </Text>
            <Button
              label="去扫码配对"
              icon={QrCode}
              onPress={() => {
                onClose();
                router.push("/pair");
              }}
            />
          </View>
        ) : !peerOnline ? (
          <Banner text="桌面端当前离线，上线后才能派发新任务。" tone="amber" />
        ) : (
          <>
            <Text style={[styles.subtitle, { color: theme.textTertiary }]}>
              在 {active.hostName} 上执行
            </Text>

            {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}

            <SectionLabel style={styles.firstSection}>工作区</SectionLabel>
            {projects.length === 0 ? (
              <Text style={[styles.hint, { color: theme.textTertiary }]}>桌面端还没有登记项目目录</Text>
            ) : (
              <View>
                {projects.map((project) => {
                  const selected = project.path === workspace;
                  return (
                    <PressableScale
                      key={project.path}
                      accessibilityLabel={project.name}
                      onPress={() => setWorkspace(project.path)}
                      scaleTo={pressScale.subtle}
                      style={[
                        styles.projectRow,
                        { borderBottomColor: theme.border }
                      ]}
                    >
                      <View style={styles.flex}>
                        <Text
                          style={[
                            styles.projectName,
                            { color: theme.text, fontWeight: selected ? "700" : "500" }
                          ]}
                          numberOfLines={1}
                        >
                          {project.name}
                        </Text>
                        <Text style={[styles.projectPath, { color: theme.textTertiary }]} numberOfLines={1}>
                          {project.path}
                        </Text>
                      </View>
                      {selected ? <Check size={18} color={theme.text} strokeWidth={2.3} /> : null}
                    </PressableScale>
                  );
                })}
              </View>
            )}

            <SectionLabel>执行方式</SectionLabel>
            <FilterChips
              options={[
                { value: "local", label: "项目目录执行" },
                { value: "worktree", label: "工作树隔离" }
              ]}
              value={isolation}
              onChange={setIsolation}
            />
            <Text style={[styles.hint, { color: theme.textTertiary }]}>
              {isolation === "local"
                ? "直接在所选项目目录中执行，请确保当前工作区已保存。"
                : "在独立 git worktree 分支中执行，完成后可预览 Diff 再决定是否应用。"}
            </Text>

            <SectionLabel>任务指令</SectionLabel>
            <Field
              value={prompt}
              onChangeText={setPrompt}
              placeholder="例如：修复推送注册逻辑，并补充测试"
              multiline
              maxLength={4000}
            />

            <AttachmentPicker images={images} onChange={setImages} disabled={busy} onError={setError} />

            <TaskModelPicker models={taskModels} value={taskModelId} onChange={chooseModel} />

            {capabilities.includes("remote.task-control.v1") ? (
              <View style={styles.planRow}>
                <View style={styles.flex}>
                  <Text style={[styles.planTitle, { color: theme.text }]}>批准计划后再执行</Text>
                  <Text style={[styles.hint, { color: theme.textTertiary }]}>
                    计划生成后先暂停，确认后再运行专家节点
                  </Text>
                </View>
                <Switch value={requirePlanApproval} onValueChange={setRequirePlanApproval} disabled={busy} />
              </View>
            ) : null}

            <Button
              label={busy && images.some((i) => i.uploadState !== "uploaded") ? "上传并派发…" : "派发到桌面端"}
              size="lg"
              icon={Send}
              loading={busy}
              disabled={!prompt.trim() || !workspace}
              onPress={() => void handleDispatch()}
            />
          </>
        )}
      </ScrollView>
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { paddingHorizontal: spacing.l, paddingBottom: spacing.xl, gap: spacing.s },
  subtitle: { ...typeScale.footnote, marginTop: -spacing.xs },
  firstSection: { marginTop: spacing.s },
  notReady: { gap: spacing.m, paddingVertical: spacing.m },
  hint: { ...typeScale.caption, fontWeight: "400", lineHeight: 18 },
  projectRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.m,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  projectName: { ...typeScale.body },
  projectPath: { ...typeScale.caption, fontWeight: "400", marginTop: 2 },
  planRow: { flexDirection: "row", alignItems: "center", gap: spacing.m, paddingVertical: spacing.xs },
  planTitle: { ...typeScale.callout, fontWeight: "600" }
});
