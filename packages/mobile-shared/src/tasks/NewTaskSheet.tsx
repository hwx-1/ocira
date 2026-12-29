import { useSheetExit } from "@/navigation/useSheetExit";
import { useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, ScrollView, StyleSheet, Text, View } from "react-native";
import { Check, ChevronDown, ChevronUp, Folder, QrCode, Send, ShieldAlert, ShieldCheck } from "lucide-react-native";
import { ensureUploadedImages, type PickedImage } from "../media/attachments";
import { prefs } from "../lib/storage";
import { useRemote } from "../state/remote";
import { useTheme } from "../theme/ThemeProvider";
import { spacing, typeScale } from "../theme/tokens";
import { AttachmentPicker } from "../media/AttachmentPicker";
import { ListRow } from "../components/ChatChrome";
import { TaskModelPicker } from "./TaskModelPicker";
import { Appear, Banner, Button, Field, PressableScale, Segmented, Sheet, Toggle } from "../components/ui";

const LAST_TASK_MODEL_PREF = "last-task-model-id";
const LAST_TASK_SANDBOX_PREF = "last-task-sandbox-mode";
type TaskSandboxMode = "read-only" | "workspace-write" | "full-access";
const SANDBOX_OPTIONS: ReadonlyArray<{ value: TaskSandboxMode | null; label: string; desc: string }> = [
  { value: null, label: "跟随桌面", desc: "使用电脑端当前的执行权限设置" },
  { value: "read-only", label: "只读", desc: "只能阅读和分析，不修改任何文件" },
  { value: "workspace-write", label: "工作区可写", desc: "可在工作区内修改文件，越界与命令操作需审批" },
  { value: "full-access", label: "完全访问", desc: "可读写本机文件并执行命令（仍受电脑端策略上限约束）" }
];

export function NewTaskSheet({
  visible, onClose, initialWorkspace, initialPrompt
}: {
  visible: boolean;
  onClose: () => void;
  initialWorkspace?: string;
  initialPrompt?: string;
}) {
  const router = useRouter();
  const exit = useSheetExit(onClose);
  const [advanced, setAdvanced] = useState(false);
  const { theme } = useTheme();
  const { active, peerOnline, projects, taskModels, capabilities, startTask, uploadAttachment } = useRemote();
  const [workspace, setWorkspace] = useState(initialWorkspace ?? "");
  const [choosingWorkspace, setChoosingWorkspace] = useState(false);
  const [confirmDirect, setConfirmDirect] = useState(false);
  const [isolation, setIsolation] = useState<"local" | "worktree">("worktree");
  const [prompt, setPrompt] = useState(initialPrompt ?? "");
  const [taskModelId, setTaskModelId] = useState<string | null>(null);
  const [sandboxMode, setSandboxMode] = useState<TaskSandboxMode | null>(null);
  const [choosingSandbox, setChoosingSandbox] = useState(false);
  const [requirePlanApproval, setRequirePlanApproval] = useState(false);
  const [images, setImages] = useState<PickedImage[]>([]);
  const [busy, setBusy] = useState(false);
  const dispatching = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const selected = projects.find((project) => project.path === workspace);
  const taskControl = capabilities.includes("remote.task-control.v1");
  const sandboxControl = capabilities.includes("remote.task-sandbox.v1");
  const device = useRef(active?.pairingId);
  device.current = active?.pairingId;
  const modelChanged = useRef(false);

  useEffect(() => {
    if (!visible) return;
    setError(null);
    setConfirmDirect(false);
    setAdvanced(false);
    setChoosingWorkspace(false);
    setChoosingSandbox(false);
    setWorkspace(initialWorkspace ?? "");
    if (initialPrompt) setPrompt(initialPrompt);
  }, [initialPrompt, initialWorkspace, visible]);

  useEffect(() => {
    if (visible && !workspace && projects[0]) setWorkspace(projects[0].path);
  }, [visible, projects, workspace]);

  useEffect(() => {
    setWorkspace(initialWorkspace ?? "");
    setConfirmDirect(false);
    setImages([]);
    setRequirePlanApproval(false);
  }, [active?.pairingId, initialWorkspace]);

  useEffect(() => {
    void prefs.get<string>(LAST_TASK_SANDBOX_PREF, "").then((saved) => {
      if (SANDBOX_OPTIONS.some((option) => option.value === (saved || null))) setSandboxMode((saved || null) as TaskSandboxMode | null);
    });
  }, []);

  const chooseSandbox = useCallback((value: TaskSandboxMode | null) => {
    setSandboxMode(value);
    setChoosingSandbox(false);
    void prefs.set(LAST_TASK_SANDBOX_PREF, value ?? "");
  }, []);

  // 直接修改原目录的选择仅适用于当前设备、当前项目和本次打开的任务。
  useEffect(() => {
    setIsolation("worktree");
  }, [active?.pairingId, peerOnline, visible, workspace]);

  useEffect(() => {
    void prefs.get<string>(LAST_TASK_MODEL_PREF, "").then((saved) => {
      if (saved && !modelChanged.current) setTaskModelId(saved);
    });
  }, []);

  const chooseModel = useCallback((id: string | null) => {
    modelChanged.current = true;
    setTaskModelId(id);
    void prefs.set(LAST_TASK_MODEL_PREF, id ?? "");
  }, []);

  useEffect(() => {
    if (taskModelId && taskModels.length && !taskModels.some((model) => model.id === taskModelId && model.available)) {
      chooseModel(null);
    }
  }, [chooseModel, taskModelId, taskModels]);

  const handleDispatch = async () => {
    const text = prompt.trim();
    if (dispatching.current || !active || !peerOnline || !text || !selected) return;
    dispatching.current = true;
    setBusy(true);
    setError(null);
    try {
      const attachmentIds = await ensureUploadedImages(images, uploadAttachment, (localId, attachment) => {
        setImages((current) => current.map((image) => image.localId === localId
          ? { ...image, uploadState: "uploaded", attachment, error: undefined } : image));
      });
      if (device.current !== active.pairingId) throw new Error("已切换设备，请重新确认工作区。");
      const result = await startTask({
        prompt: text,
        workspace: selected.path,
        isolation,
        ...(taskModelId ? { modelChoice: { mode: "manual" as const, modelId: taskModelId } } : {}),
        attachmentIds,
        requirePlanApproval: taskControl && requirePlanApproval,
        ...(sandboxControl && sandboxMode ? { sandboxMode } : {})
      });
      setPrompt("");
      setImages([]);
      exit.leave(() => router.push({ pathname: "/task/[id]", params: { id: result.taskId } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      dispatching.current = false;
    }
  };

  return (
    <Sheet art={confirmDirect ? "warning" : "edit"} visible={visible} centered={confirmDirect}
      onClose={confirmDirect ? () => setConfirmDirect(false) : onClose} onDismiss={exit.onDismiss}
      dismissible={!busy} title={confirmDirect ? "直接修改原目录？" : "新建任务"}>
      {confirmDirect ? <ScrollView contentContainerStyle={styles.body}>
        <Text style={[typeScale.body, { color: theme.textSecondary }]}>这项任务会直接修改「{selected?.name}」中的文件。请先保存当前工作。</Text>
        <Button label="确认派发" onPress={() => { setConfirmDirect(false); void handleDispatch(); }} loading={busy} disabled={!selected || !peerOnline} />
        <Button label="取消" variant="ghost" onPress={() => setConfirmDirect(false)} />
      </ScrollView> :
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
        {!active ? (
          <View style={styles.notReady}>
            <Text style={[styles.hint, { color: theme.textSecondary }]}>连接电脑后，即可把任务交给桌面端。</Text>
            <Button label="扫码配对" icon={QrCode} onPress={() => exit.leave(() => router.push("/pair"))} />
          </View>
        ) : !peerOnline ? (
          <Banner text="电脑已离线，重新连接后可以继续。" tone="amber" />
        ) : (
          <>
            <Text style={[styles.hint, { color: theme.textSecondary }]}>在 {active.hostName} 上执行</Text>
            <Field
              accessibilityLabel="任务指令"
              value={prompt}
              onChangeText={setPrompt}
              placeholder="希望电脑完成什么？"
              multiline
              maxLength={4000}
              editable={!busy}
            />
            <AttachmentPicker images={images} onChange={setImages} disabled={busy} onError={setError} />
            {projects.length === 0 ? (
              <Text style={[styles.hint, { color: theme.amber }]}>请先在电脑端添加项目目录。</Text>
            ) : (
              <>
                <PressableScale
                  accessibilityLabel={`选择工作区，${selected?.path ?? "未选择"}`}
                  accessibilityState={{ expanded: choosingWorkspace }}
                  onPress={() => { Keyboard.dismiss(); setChoosingWorkspace(!choosingWorkspace); }}
                  disabled={busy}
                  style={[styles.row, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }]}
                >
                  <Folder size={18} color={theme.textSecondary} />
                  <View style={styles.flex}>
                    <Text style={[styles.name, { color: theme.text }]} numberOfLines={1}>{selected?.name ?? "选择工作区"}</Text>
                    {selected ? <Text style={[styles.path, { color: theme.textSecondary }]}>{selected.path}</Text> : null}
                  </View>
                  {choosingWorkspace ? <ChevronUp size={16} color={theme.textSecondary} /> : <ChevronDown size={16} color={theme.textSecondary} />}
                </PressableScale>
                {choosingWorkspace ? (
                  <Appear offset={4}>
                    {projects.map((project) => (
                      <ListRow key={project.path} title={project.name} subtitle={project.path}
                        selected={project.path === workspace} disabled={busy}
                        right={project.path === workspace ? <Check size={18} color={theme.text} /> : undefined}
                        onPress={() => { setWorkspace(project.path); setChoosingWorkspace(false); }} />
                    ))}
                  </Appear>
                ) : null}
              </>
            )}
            {theme.monochrome && <PressableScale accessibilityLabel="执行选项" accessibilityState={{ expanded: advanced }}
              onPress={() => { Keyboard.dismiss(); setAdvanced(!advanced); }} style={styles.row}>
              <View style={styles.flex}>
                <Text style={[styles.name, { color: theme.text }]}>执行选项</Text>
                <Text style={[styles.path, { color: theme.textSecondary }]}>{[
                  taskModels.find(model => model.id === taskModelId)?.displayName || "默认模型",
                  isolation === "local" ? "直接修改项目目录" : "隔离工作树",
                  sandboxControl && SANDBOX_OPTIONS.find(option => option.value === sandboxMode)?.label,
                  requirePlanApproval && taskControl && "先审批计划"
                ].filter(Boolean).join(" · ")}</Text>
              </View>
              {advanced ? <ChevronUp size={16} color={theme.textSecondary} /> : <ChevronDown size={16} color={theme.textSecondary} />}
            </PressableScale>}
            {(!theme.monochrome || advanced) && <>
            <TaskModelPicker models={taskModels} value={taskModelId} onChange={chooseModel} disabled={busy} />
            {sandboxControl ? (
              <>
                <PressableScale
                  accessibilityLabel={`执行权限，${SANDBOX_OPTIONS.find((option) => option.value === sandboxMode)?.label ?? "跟随桌面"}`}
                  accessibilityState={{ expanded: choosingSandbox }}
                  onPress={() => { Keyboard.dismiss(); setChoosingSandbox(!choosingSandbox); }}
                  disabled={busy}
                  style={[styles.row, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.border }]}
                >
                  {sandboxMode === "full-access" ? <ShieldAlert size={18} color={theme.amber} /> : <ShieldCheck size={18} color={theme.textSecondary} />}
                  <View style={styles.flex}>
                    <Text style={[styles.name, { color: sandboxMode === "full-access" ? theme.amber : theme.text }]} numberOfLines={1}>
                      {SANDBOX_OPTIONS.find((option) => option.value === sandboxMode)?.label ?? "跟随桌面"}
                    </Text>
                    <Text style={[styles.path, { color: theme.textSecondary }]} numberOfLines={1}>执行权限 · 仅可收紧电脑端当前权限</Text>
                  </View>
                  {choosingSandbox ? <ChevronUp size={16} color={theme.textSecondary} /> : <ChevronDown size={16} color={theme.textSecondary} />}
                </PressableScale>
                {choosingSandbox ? (
                  <Appear offset={4}>
                    {SANDBOX_OPTIONS.map((option) => (
                      <ListRow key={option.value ?? "follow"} title={option.label} subtitle={option.desc}
                        selected={option.value === sandboxMode} disabled={busy}
                        right={option.value === sandboxMode ? <Check size={18} color={theme.text} /> : undefined}
                        onPress={() => chooseSandbox(option.value)} />
                    ))}
                  </Appear>
                ) : null}
              </>
            ) : null}
            <Text style={[styles.path, { color: theme.textSecondary }]}>执行位置</Text>
            <Segmented
              options={[{ value: "worktree", label: "隔离工作树" }, { value: "local", label: "项目目录" }]}
              value={isolation}
              disabled={busy}
              onChange={setIsolation}
            />
            <Appear key={isolation} offset={4}>
            <Text style={[styles.hint, { color: isolation === "local" ? theme.amber : theme.textSecondary }]}>
              {isolation === "local" ? "直接修改所选目录。请先保存当前工作。" : "在独立分支执行，完成后可查看差异再应用。非 Git 文件夹请选择「项目目录」。"}
            </Text>
            </Appear>
            {taskControl ? (
              <View style={styles.row}>
                <Text style={[styles.name, styles.flex, { color: theme.text }]}>先审批计划，再执行</Text>
                <Toggle accessibilityLabel="先审批计划，再执行" value={requirePlanApproval} onValueChange={setRequirePlanApproval} disabled={busy} />
              </View>
            ) : null}
            </>}
            {error ? <Banner text={error} tone="red" onDismiss={() => setError(null)} /> : null}
            <Button
              label={busy ? "正在派发…" : "派发任务"}
              size="lg"
              icon={Send}
              loading={busy}
              disabled={!prompt.trim() || !selected || images.some((image) => Boolean(image.error) || !image.base64)}
              onPress={() => { Keyboard.dismiss(); if (theme.monochrome && isolation === "local") setConfirmDirect(true); else void handleDispatch(); }}
            />
          </>
        )}
      </ScrollView>}
    </Sheet>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  body: { paddingHorizontal: spacing.l, paddingBottom: spacing.l, gap: spacing.s },
  notReady: { gap: spacing.m, paddingVertical: spacing.m },
  hint: { ...typeScale.footnote },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.m, minHeight: 48, paddingVertical: spacing.xs },
  name: { ...typeScale.body },
  path: { ...typeScale.caption, fontWeight: "400", marginTop: 2 }
});
