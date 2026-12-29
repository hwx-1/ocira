import { useCallback, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Keyboard, RefreshControl, ScrollView, StyleSheet, Text, View } from "react-native";
import { useFocusEffect, useRouter } from "expo-router";
import { Check, CircleHelp, ListFilter, LoaderCircle, MessagesSquare, Plus, Search, SquarePen, UsersRound } from "lucide-react-native";
import { BotAvatar } from "@/components/BotAvatar";
import { CircleButton, ListRow, PageHeader } from "@/components/ChatChrome";
import { Banner, Button, EmptyState, PressableScale, Screen, Sheet } from "@/components/ui";
import { filterGroups, groupAccess } from "@/groups/group-chat";
import { useGroupBots } from "@/groups/useGroupBots";
import { groupParticipants } from "@/lib/mobile-search";
import { formatRelativeTime } from "@/lib/format";
import { prefs } from "@/lib/storage";
import type { MobileGroupInfo } from "@/lib/types";
import { useSheetExit } from "@/navigation/useSheetExit";
import { useDrawer } from "@/state/drawer";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { Caption, Faces, MemberRow, SearchField, layout as s } from "../../src/groups/Rows";

const panels = { filter: "筛选群聊", member: "按成员筛选", add: "发起协作", choose: "在哪个群里开始？", access: "开启群聊管理" };
const filters = [["全部群聊", MessagesSquare], ["有待确认方案", CircleHelp], ["正在执行", LoaderCircle]] as const;

export default function Groups() {
  const { active } = useRemote();
  return <Directory key={active?.pairingId} />;
}

function Directory() {
  const router = useRouter();
  const { theme } = useTheme();
  const { openDrawer } = useDrawer();
  const { active, peerOnline, capabilities, request, subscribeEvents } = useRemote();
  const { bots, refreshBots } = useGroupBots();
  const access = groupAccess(capabilities);
  const readable = peerOnline && access.read;
  const manage = access.send && capabilities.includes("remote.groups.manage.v1");
  const [groups, setGroups] = useState<MobileGroupInfo[]>([]);
  const [seen, setSeen] = useState<Record<string, number>>({});
  const [member, setMember] = useState("");
  const [filter, setFilter] = useState(0);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [panel, setPanel] = useState<keyof typeof panels>();
  const close = () => setPanel(undefined);
  const { leave, onDismiss } = useSheetExit(close);
  const revision = useRef(0);
  const load = useCallback(async (manual = false) => {
    if (!readable) return;
    const ticket = ++revision.current;
    if (manual) setLoading(true);
    try {
      const [rows] = await Promise.all([request<MobileGroupInfo[]>("group.list", { overview: true }), refreshBots()]);
      const read = await Promise.all(rows.map(async row => [row.id, await prefs.get("group-read:" + active?.pairingId + ":" + row.id, 0)] as const));
      if (ticket !== revision.current) return;
      setSeen(Object.fromEntries(read));
      setGroups(rows);
      setError("");
    } catch (err) {
      if (ticket === revision.current) setError(err instanceof Error ? err.message : String(err));
    } finally { if (ticket === revision.current) setLoading(false); }
  }, [active?.pairingId, readable, refreshBots, request]);
  useFocusEffect(useCallback(() => {
    if (!readable) { setGroups([]); close(); return; }
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeEvents(ev => {
      if (timer || !ev.type.startsWith("group.")) return;
      timer = setTimeout(() => { timer = undefined; void load(); }, 350);
    });
    return () => { revision.current++; clearTimeout(timer); unsubscribe(); };
  }, [load, readable, subscribeEvents]));
  const people = useMemo(() => groupParticipants(groups, bots), [groups, bots]);
  const selected = people.find(bot => bot.id === member);
  const rows = useMemo(() => filterGroups(groups, bots, query)
    .filter(g => (!selected || g.memberIds.includes(selected.id)) && (filter === 1 ? g.pending : filter === 2 ? g.running : true)),
    [groups, bots, query, selected, filter]);
  const open = (id: string, fresh = false) => router.push({ pathname: "/group/[id]", params: { id, ...(fresh && { fresh: "1" }) } });
  const create = () => {
    Keyboard.dismiss();
    if (!active) router.push("/pair");
    else setPanel(readable && manage ? "add" : "access");
  };
  return <Screen>
    <PageHeader title="群聊" onMenu={openDrawer} right={<CircleButton icon={Plus} label="发起协作" onPress={create} />} />
    {!readable ? <EmptyState icon={UsersRound}
      title={!active ? "和你的 Bot 团队一起工作" : !peerOnline ? "电脑暂时离线" : "电脑尚未开放群聊"}
      subtitle={!active ? "配对电脑后，就可以在这里讨论、派发任务和确认方案。" : !peerOnline ? "电脑重新上线后，群聊会自动同步。" : "在电脑的连接设置中允许手机查看群聊。"}
      actionLabel={active ? "查看连接设置" : "去配对电脑"} onAction={() => router.push(active ? "/(tabs)/settings" : "/pair")} />
    : <FlatList data={rows} keyExtractor={item => item.id} automaticallyAdjustKeyboardInsets keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled"
      contentContainerStyle={[s.content, { paddingTop: 6, flexGrow: 1 }]}
      refreshControl={<RefreshControl refreshing={loading && !!groups.length} tintColor={theme.text} onRefresh={() => void load(true)} />}
      ListHeaderComponent={<>
        <SearchField query={query} change={setQuery} placeholder="搜索群聊、项目或成员" />
        {!!people.length && <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ gap: 18, paddingVertical: 16 }}>
          {[undefined, ...people].map(bot => {
            const checked = bot === selected;
            return <PressableScale key={bot?.id ?? "all"} accessibilityState={{ selected: checked }} onPress={() => setMember(checked ? "" : bot?.id ?? "")}
              style={{ width: 56, alignItems: "center", gap: 6 }}>
              <View style={{ height: 52, width: 52, borderRadius: 26, alignItems: "center", justifyContent: "center",
                borderWidth: 1.7, borderColor: checked ? theme.text : "transparent", backgroundColor: bot ? theme.bg : theme.bgSubtle }}>
                {bot ? <BotAvatar avatar={bot.avatar} size={44} style={{ borderRadius: 22 }} /> : <UsersRound size={22} color={theme.text} />}
              </View>
              <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: checked ? "600" : "400", color: checked ? theme.text : theme.textSecondary }}>{bot?.name ?? "全部"}</Text>
            </PressableScale>;
          })}
        </ScrollView>}
        <Caption title={query ? "搜索结果" : filter ? filters[filter][0] : selected ? selected.name + "参与的群聊" : "最近活跃"}
          action="筛选" onPress={() => { Keyboard.dismiss(); setPanel("filter"); }} />
        {!!error && <Banner text={error} onDismiss={() => setError("")} />}
      </>}
      ListEmptyComponent={loading ? <ActivityIndicator color={theme.text} /> : error ? <Button label="重新加载" variant="ghost" onPress={() => void load(true)} />
        : groups.length ? <EmptyState icon={Search} title="没有匹配的群聊" actionLabel="清空筛选" onAction={() => { setFilter(0); setQuery(""); setMember(""); }} />
        : <EmptyState icon={UsersRound} title="还没有群聊" actionLabel="新建群聊" onAction={create} />}
      renderItem={({ item }) => {
        const last = item.lastMessage;
        const author = last?.botId && bots[last.botId]?.name;
        const preview = last?.content ? (author ? author + "：" : "") + last.content : [item.projectName ?? item.projectPath?.split("/").pop(), item.memberIds.length + " 位成员"].filter(Boolean).join(" · ");
        return <PressableScale accessibilityLabel={item.name + "，" + preview} onPress={() => open(item.id)} style={s.row}>
          <Faces ids={item.memberIds} bots={bots} unread={item.pending || !!(last && last.id > seen[item.id])} />
          <View style={[s.fill, { minHeight: 82, justifyContent: "center", gap: 5, borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
            <View style={s.row}><Text numberOfLines={1} style={[s.fill, s.title, { color: theme.text }]}>{item.name}</Text>
              <Text style={[s.caption, { color: theme.textSecondary }]}>{formatRelativeTime(last?.createdAt ?? item.updatedAt)}</Text></View>
            <Text numberOfLines={1} style={{ fontSize: 14, color: theme.textSecondary }}>{preview}</Text>
          </View>
        </PressableScale>;
      }} />}
    <Sheet visible={!!panel} title={panel ? panels[panel] : ""} art="team" onClose={close} onDismiss={onDismiss}
      onBack={panel === "choose" ? () => setPanel("add") : panel === "member" ? () => setPanel("filter") : undefined}>
      <ScrollView contentContainerStyle={s.content}>
        {panel === "filter" && <>
          {filters.map(([title, icon], i) => <ListRow key={title} title={title} icon={icon} hideBorder={false}
            right={filter === i && <Check size={19} color={theme.text} />} onPress={() => { setFilter(i); if (!i) setMember(""); close(); }} />)}
          <ListRow title="按成员筛选" icon={ListFilter} chevron disabled={!people.length} onPress={() => setPanel("member")} />
        </>}
        {panel === "member" && people.map(bot => <MemberRow key={bot.id} bot={bot} selected={member === bot.id} onPress={() => { setMember(bot.id); close(); }} />)}
        {panel === "add" && <>
          <ListRow title="新建群聊" icon={UsersRound} subtitle="选择项目和参与的 Bot" chevron hideBorder={false} onPress={() => leave(() => router.push("/group-create"))} />
          <ListRow title="在群里开新对话" icon={SquarePen} subtitle="使用同一组成员，单独保留上下文" chevron disabled={!groups.length} onPress={() => setPanel("choose")} />
        </>}
        {panel === "choose" && groups.map(g => <ListRow key={g.id} icon={MessagesSquare} title={g.name} subtitle={g.memberIds.length + " 位成员"}
          chevron hideBorder={false} onPress={() => leave(() => open(g.id, true))} />)}
        {panel === "access" && <Text style={[s.text, { color: theme.textSecondary }]}>请连接电脑，在桌面端的连接设置中开启群聊查看、派发和管理权限。授权后可创建群聊、开启独立对话和暂停计划。</Text>}
      </ScrollView>
    </Sheet>
  </Screen>;
}
