import { useEffect, useState } from "react";
import { Keyboard, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Archive, Check, ChevronDown, Folder, ListFilter, Plus, QrCode, Search, X } from "lucide-react-native";
import { CircleButton, ListRow, PageHeader } from "@/components/ChatChrome";
import { PressableScale, Sheet } from "@/components/ui";
import { useSheetExit } from "@/navigation/useSheetExit";
import { useTheme } from "@/theme/ThemeProvider";
import { typeScale } from "@/theme/tokens";
import type { TaskFilter } from "./task-project-groups";

type Source = "live" | "cloud";
type Props = {
  scope: Source; changeScope: (next: Source) => void;
  query: string; setQuery: (value: string) => void;
  menu: () => void; create: () => void; paired: boolean; online: boolean;
  device: string; deviceLabel: string; devices: () => void;
  filter: TaskFilter; filters: { value: TaskFilter; label: string }[];
  counts: Record<TaskFilter, number>; setFilter: (next: TaskFilter) => void;
  project?: string; pickProject?: () => void; clearProject: () => void;
  archived: boolean; setArchived: (value: boolean) => void;
};

export function TaskToolbar(props: Props) {
  const { scope, changeScope, query, setQuery, online, paired, project, pickProject,
    filters, filter, setFilter, archived, setArchived } = props;
  const { theme } = useTheme();
  const [searching, search] = useState(false);
  const [choosing, choose] = useState(false);
  const exit = useSheetExit(() => choose(false));
  const live = scope === "live";
  const status = filter === "all" ? null : filters.find(f => f.value === filter)?.label;
  const summary = live ? [project, status].filter(Boolean).join(" · ") : archived ? "已归档" : "";
  const canQuery = !live || paired;
  useEffect(() => {
    if (!canQuery) search(false);
    if (!live || !paired) choose(false);
  }, [canQuery, live, paired]);
  const finishSearch = () => { search(false); setQuery(""); Keyboard.dismiss(); };
  return <>
    {searching && canQuery ? <View style={s.searchLine}>
      <View style={[s.input, { backgroundColor: theme.bgSubtle }]}>
        <Search color={theme.textTertiary} size={18} />
        <TextInput autoFocus value={query} onChangeText={setQuery} accessibilityLabel="搜索任务" autoCorrect={false}
          autoCapitalize="none" returnKeyType="search" selectionColor={theme.text}
          placeholder={live ? "任务、项目或分支" : "已加载的任务、项目或设备"}
          placeholderTextColor={theme.textTertiary} style={[s.textInput, { color: theme.text }]} />
        {!!query && <CircleButton icon={X} label="清空搜索" onPress={() => setQuery("")} />}
      </View>
      <PressableScale accessibilityLabel="取消搜索" onPress={finishSearch} style={s.cancel}>
        <Text style={[typeScale.body, { color: theme.text }]}>取消</Text>
      </PressableScale>
    </View> :
      <PageHeader title="任务" onMenu={props.menu} right={<>
        {canQuery && <CircleButton icon={Search} label="搜索任务" onPress={() => search(true)} />}
        <CircleButton icon={online ? Plus : QrCode} label={online ? "发起新任务" : "配对新的电脑"} onPress={props.create} />
      </>} />}
    <View style={[s.tabs, { borderColor: theme.border }]}>
      {(["live", "cloud"] as const).map(id => {
        const selected = scope === id;
        const label = id === "live" ? "实时" : "云端历史";
        return <PressableScale key={id} accessibilityRole="tab" accessibilityLabel={label}
          accessibilityState={{ selected }} onPress={() => {
            if (!selected) { finishSearch(); changeScope(id); }
          }} style={[s.tab, { borderColor: selected ? theme.text : "transparent" }]}>
          <Text style={[typeScale.body, { color: selected ? theme.text : theme.textTertiary, fontWeight: selected ? "600" : "400" }]}>{label}</Text>
        </PressableScale>;
      })}
      <View style={s.spacer}>
        {live && <PressableScale accessibilityLabel={props.deviceLabel}
          onPress={() => { Keyboard.dismiss(); props.devices(); }} style={s.device}>
          <Text numberOfLines={1} style={[typeScale.footnote, { flexShrink: 1, color: theme.textSecondary }]}>{props.device}</Text>
          <ChevronDown size={14} color={theme.textSecondary} />
        </PressableScale>}
      </View>
      {canQuery && (live ? <CircleButton flat icon={ListFilter} label="筛选任务" onPress={() => { Keyboard.dismiss(); choose(true); }} /> :
        <PressableScale accessibilityRole="switch" accessibilityLabel="已归档" accessibilityState={{ checked: archived }}
          onPress={() => setArchived(!archived)} style={s.device}>
          <Archive size={16} color={archived ? theme.text : theme.textSecondary} />
          <Text style={[typeScale.footnote, { color: archived ? theme.text : theme.textSecondary }]}>已归档</Text>
        </PressableScale>)}
    </View>
    {!!summary && <PressableScale accessibilityLabel="清除筛选" onPress={() => {
      if (live) { props.clearProject(); setFilter("all"); } else setArchived(false);
    }} containerStyle={{ alignSelf: "flex-start", maxWidth: "100%" }} style={s.applied}>
      <Text style={[typeScale.callout, { color: theme.text, flexShrink: 1 }]} numberOfLines={1}>{summary}</Text>
      <X size={15} color={theme.textSecondary} />
    </PressableScale>}
    <Sheet art="folder" title="筛选任务" visible={choosing && live && paired} onClose={() => choose(false)} onDismiss={exit.onDismiss}>
      <ScrollView contentContainerStyle={s.sheet}>
        {pickProject && <ListRow icon={Folder} title="筛选项目" time={project || "全部项目"} chevron onPress={() => exit.leave(pickProject)} />}
        {filters.map(({ label, value }) => <ListRow key={value} title={label}
          time={String(props.counts[value])} selected={value === filter}
          right={value === filter ? <Check size={19} color={theme.text} /> : undefined}
          onPress={() => { setFilter(value); choose(false); }} />)}
      </ScrollView>
    </Sheet>
  </>;
}

const s = StyleSheet.create({
  searchLine: { flexDirection: "row", alignItems: "center", minHeight: 66, paddingHorizontal: 18, gap: 10 },
  input: { flex: 1, flexDirection: "row", alignItems: "center", borderRadius: 12, paddingLeft: 12, gap: 8 },
  textInput: { flex: 1, ...typeScale.body, minHeight: 44, paddingRight: 6 },
  cancel: { minHeight: 44, justifyContent: "center" },
  tabs: { flexDirection: "row", alignItems: "center", marginHorizontal: 20, borderBottomWidth: StyleSheet.hairlineWidth },
  tab: { justifyContent: "center", minHeight: 46, paddingHorizontal: 2, paddingVertical: 6, borderBottomWidth: 2, marginRight: 18 },
  spacer: { flex: 1, minWidth: 0 },
  device: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 5, minHeight: 44 },
  applied: { alignSelf: "flex-start", maxWidth: "90%", paddingHorizontal: 20, flexDirection: "row", minHeight: 44, alignItems: "center", gap: 6 },
  sheet: { paddingHorizontal: 20, paddingBottom: 18 }
});
