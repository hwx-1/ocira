import { type ComponentRef, useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Keyboard, Pressable, StyleSheet, Text, TextInput, View, useWindowDimensions } from "react-native";
import { useRouter } from "expo-router";
import { ArrowDown, ArrowUp, AtSign, ChevronDown, ChevronRight, ChevronsUpDown, CircleHelp, CircleStop, Ellipsis, ListChecks, MessagesSquare, SquarePen, UsersRound, Zap } from "lucide-react-native";
import { BotAvatar } from "@/components/BotAvatar";
import { CircleButton, TopBar } from "@/components/ChatChrome";
import { Markdown } from "@/components/Markdown";
import { Talk } from "@/components/OciraIcons";
import { Appear, Banner, Button, EmptyState, PressableScale, Screen, useReducedMotion } from "@/components/ui";
import { inGroupThread, insertGroupMention } from "@/groups/group-chat";
import { useGroupRoom } from "@/groups/useGroupRoom";
import { prefs } from "@/lib/storage";
import type { MobileGroupMessageView } from "@/lib/types";
import { KeyboardViewport } from "@/navigation/KeyboardViewport";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { bodyOf, states, timeOf, type Draft, type Panel } from "./message";
import { RoomPanels } from "./RoomPanels";
import { layout as s } from "./Rows";

export function Room({ groupId, threadId, initial, fresh, created, switchTo }: {
  groupId: string; threadId?: string; initial?: Draft; fresh: boolean; created: boolean;
  switchTo: (thread: string, draft: Draft) => void;
}) {
  const router = useRouter();
  const { theme } = useTheme();
  const { active } = useRemote();
  const { height, width } = useWindowDimensions();
  const [editing, setEditing] = useState(false);
  const compact = height < 500;
  const hideContext = compact || (editing && height < 760);
  const reduced = useReducedMotion();
  const room = useGroupRoom(groupId, threadId, initial?.text, initial?.mode, initial?.retry);
  const { group, bots, statuses, draft, setDraft, dispatchMode, sending, visibleMessages: messages, pendingGates, grants,
    manage, readable, threads, planState, follow, showLatest, jumpToLatest, listRef, tailLayout, handleSend } = room;
  const [panel, setPanel] = useState<Panel | undefined>(fresh ? "new" : undefined);
  const [source, setSource] = useState<number>();
  const [toast, setToast] = useState("");
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const selection = useRef({ start: draft.length, end: draft.length });
  const [lines, setLines] = useState(0);
  const current = threads.find(t => threadId ? t.id === threadId : t.isDefault);
  const activeMembers = statuses.filter(m => !manage || inGroupThread(m, current));
  const running = activeMembers.filter(m => m.status === "running" || m.status === "queued");
  const canPause = manage && (planState === "executing" || planState === "reviewing");
  const canSend = !!group && readable && grants.send;
  const time = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const target = useRef<number | undefined>(undefined);
  const last = messages.at(-1)?.id;
  const back = () => router.canGoBack() ? router.back() : router.replace("/(tabs)/groups");
  const open = (next: Panel) => { Keyboard.dismiss(); setPanel(next); };
  const choose = (next: string) => switchTo(next, { text: draft, mode: dispatchMode, retry: room.unconfirmed });
  const info = (text: string) => { clearTimeout(time.current); setToast(text); time.current = setTimeout(() => setToast(""), 1750); };
  useEffect(() => () => clearTimeout(time.current), []);
  useEffect(() => {
    if (last && !threadId && active && !showLatest) void prefs.set("group-read:" + active.pairingId + ":" + groupId, last);
  }, [active, groupId, threadId, last, showLatest]);
  const focus = (position?: number) => requestAnimationFrame(() => {
    input.current?.focus();
    if (position != null) input.current?.setSelection?.(position, position);
  });
  const mention = (name: string) => {
    const { start, end } = selection.current;
    const next = insertGroupMention(draft, name, start, end);
    if (next.text.length > 4000) { info("消息超过 4000 字，无法添加提及"); return; }
    setDraft(next.text);
    focus(next.caret);
  };
  const onLatest = useCallback(() => {
    if (follow.current) listRef.current?.scrollToEnd({ animated: false });
  }, [follow, listRef]);
  const line = { borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth };
  const author = (m: MobileGroupMessageView) => m.sender === "user" ? "我" : m.botId ? bots[m.botId]?.name ?? "成员" : "系统";
  const gate = pendingGates[0];
  const latestBot = new Map<string, number>();
  for (const m of messages) if (m.botId) latestBot.set(m.botId, m.id);
  const maxInput = compact ? 48 : height < 730 ? 85 : 116;
  if (!group || !readable) return <Screen bottomInset>
    <TopBar onBack={back} title="群聊" />
    {room.loading && readable ? <ActivityIndicator color={theme.text} style={s.fill} /> :
      <EmptyState icon={UsersRound} title={!room.peerOnline ? "电脑暂时离线" : !readable ? "电脑尚未开放此对话" : "群聊暂不可用"}
        subtitle={room.error || "重新连接后会自动同步，当前草稿仍会保留。"}
        actionLabel={threadId ? "返回主对话" : readable ? "重新加载" : "返回群聊"}
        onAction={() => threadId ? choose("") : readable ? void room.load() : back()} />}
  </Screen>;
  return <Screen bottomInset>
    <TopBar bordered onBack={back} right={<CircleButton label="群资料" icon={Ellipsis} onPress={() => open("details")} />}
      titleNode={<PressableScale accessibilityLabel="群成员" style={{ alignItems: "center", justifyContent: "center", minHeight: 44 }} onPress={() => open("members")}>
        <Text numberOfLines={1} style={[s.title, { color: theme.text }]}>{group.name}</Text>
        {!compact && <Text numberOfLines={1} style={[s.caption, { color: theme.textSecondary }]}>{group.memberIds.length} 位成员{running.length ? " · " + running.length + " 位执行中" : planState === "paused" ? " · 已暂停" : ""}</Text>}
      </PressableScale>} />
    <KeyboardViewport bottomInset style={s.fill}>
      {!hideContext && manage && <View style={[s.row, line, { marginHorizontal: 20, minHeight: 50 }]}>
        <PressableScale containerStyle={s.fill} disabled={sending} style={[s.row, { height: 48 }]} accessibilityLabel="切换群内对话" onPress={() => open("threads")}>
          <MessagesSquare size={18} color={theme.text} /><Text numberOfLines={1} style={[s.label, { color: theme.text, flexShrink: 1 }]}>{current?.title || "主对话"}</Text>
          <ChevronsUpDown color={theme.textTertiary} size={16} />
        </PressableScale>
        <PressableScale style={[s.row, { height: 48, gap: 6 }]} disabled={sending} onPress={() => open("new")}>
          <Text style={{ color: theme.textSecondary, fontSize: 14 }}>新对话</Text><SquarePen size={16} color={theme.textSecondary} />
        </PressableScale>
      </View>}
      {gate && !hideContext && <PressableScale style={[s.row, line, { minHeight: 52, marginHorizontal: 20 }]} onPress={() => open("decision")}
        accessibilityLabel={"查看 " + pendingGates.length + " 项待确认方案"}>
        <CircleHelp size={18} color={theme.text} /><Text style={[s.label, { color: theme.text }]}>等待确认</Text>
        <Text style={[s.fill, { color: theme.text, fontSize: 15 }]} numberOfLines={1}>{gate.question}</Text><ChevronRight size={16} color={theme.textSecondary} />
      </PressableScale>}
      {room.error && !panel && <Banner text={room.error} onDismiss={() => room.setError(null)} />}
      <View style={s.fill}>
        <FlatList ref={listRef} data={messages} keyExtractor={m => String(m.id)} style={s.fill} keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled" {...tailLayout} scrollEventThrottle={16} onContentSizeChange={onLatest}
          onScrollToIndexFailed={e => {
            listRef.current?.scrollToOffset({ offset: e.averageItemLength * e.index, animated: false });
            setTimeout(() => {
              if (target.current === e.index) { target.current = undefined; listRef.current?.scrollToIndex({ index: e.index, animated: false }); }
            }, 160);
          }} contentContainerStyle={{ flexGrow: 1, padding: 20, gap: 25 }}
          ListEmptyComponent={<EmptyState icon={MessagesSquare} title={created ? "群聊已创建" : "聊个新话题"}
            subtitle={created ? group.memberIds.map(id => bots[id]?.name).filter(Boolean).join("、") + " 已加入群聊" : threadId ? "成员和项目保持不变，消息记录单独保存。" : "发送消息，开始团队讨论。"} />}
          renderItem={({ item: m }) => {
            if (m.meta?.editState === "recalled") return <Text style={[s.caption, { color: theme.textTertiary, textAlign: "center" }]}>消息已撤回</Text>;
            const menu = () => { setSource(m.id); open("message"); };
            const body = bodyOf(m);
            const bot = m.botId ? bots[m.botId] : undefined;
            const status = m.botId && latestBot.get(m.botId) === m.id && activeMembers.find(p => p.botId === m.botId);
            if (m.sender === "user") return <Pressable accessibilityLabel="我的消息，长按查看更多操作" onLongPress={menu} onPress={menu}
              style={{ alignSelf: "flex-end", maxWidth: "86%", backgroundColor: theme.bgSubtle, borderRadius: 22, paddingHorizontal: 16, paddingVertical: 10 }}>
              <Text style={[s.text, { color: theme.text }]}>{body}</Text></Pressable>;
            if (!m.botId) return <View style={{ alignItems: "center" }}>
              <Pressable onPress={menu}><Text style={[s.caption, { color: theme.textSecondary }]}>{body}</Text></Pressable>
              {room.steps.length > 0 && m.id === last && <Button variant="ghost" label="查看执行进度" onPress={() => open("progress")} />}
            </View>;
            return <View style={[s.row, { alignItems: "flex-start", gap: 11 }]}>
              <Pressable onPress={menu} accessibilityLabel={author(m) + "的消息操作"} hitSlop={5}>
                <BotAvatar avatar={bot?.avatar} size={34} style={{ borderRadius: 17 }} /></Pressable>
              <View style={s.fill}>
                <Pressable onPress={menu} style={[s.row, { gap: 8, minHeight: 22, marginBottom: 4 }]}>
                  <Text style={[s.label, { color: theme.text, fontSize: 15, flexShrink: 1 }]} numberOfLines={1}>{author(m)}</Text>
                  <Text style={[s.caption, { color: theme.textTertiary }]}>{timeOf(m.createdAt)}</Text>
                  <View style={s.fill} />
                  {!!status && status.status !== "idle" && <Text style={[s.caption, { color: theme.textSecondary }]}>{states[status.status] ?? status.status}</Text>}
                </Pressable>
                <Pressable accessible={false} onLongPress={menu}><Markdown content={body} /></Pressable>
                {(m.taskId || (status && status.taskId)) && <PressableScale onPress={() => open("progress")} style={[s.row, { minHeight: 44, gap: 7 }]}>
                  <ListChecks size={16} color={theme.textSecondary} /><Text style={[s.label, { color: theme.textSecondary }]}>查看执行进度</Text>
                  <ChevronRight size={14} color={theme.textTertiary} /></PressableScale>}
              </View>
            </View>;
          }} />
        {showLatest && <View style={{ position: "absolute", bottom: 8, right: 16, backgroundColor: theme.bgSubtle, borderRadius: 24 }}>
          <CircleButton icon={ArrowDown} label="回到最新消息" onPress={jumpToLatest} /></View>}
        {!!toast && <Appear style={{ position: "absolute", bottom: 15, alignSelf: "center", borderRadius: 22, backgroundColor: theme.text, paddingHorizontal: 20, paddingVertical: 10 }}>
          <Text accessibilityLiveRegion="polite" style={{ color: theme.bg }}>{toast}</Text></Appear>}
      </View>
      {canSend ? <View style={{ marginHorizontal: 12, marginVertical: compact ? 2 : 9, padding: compact ? 2 : 7, borderWidth: 1, borderRadius: 24,
        borderColor: editing ? theme.text : theme.borderStrong, flexDirection: compact ? "row" : "column", alignItems: compact ? "center" : "stretch" }}>
        <TextInput ref={input} value={draft} accessibilityLabel="群消息" placeholder={dispatchMode === "task" ? "描述任务…" : "发消息…"} placeholderTextColor={theme.textTertiary}
          onFocus={() => setEditing(true)} onBlur={() => setEditing(false)} multiline maxLength={4000} selectionColor={theme.text} scrollEnabled={lines >= maxInput}
          onSelectionChange={e => { selection.current = e.nativeEvent.selection; }} onChangeText={setDraft}
          onContentSizeChange={e => setLines(Math.ceil(e.nativeEvent.contentSize.height))}
          style={{ flex: compact ? 1 : undefined, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 6, height: Math.min(maxInput, Math.max(40, draft ? lines : 0)),
            fontSize: 16, lineHeight: 22, color: theme.text }} />
        <View style={[s.row, { gap: 3 }]}>
          <CircleButton icon={AtSign} label="提及成员" onPress={() => open("mention")} />
          <PressableScale accessibilityLabel="协作方式" style={[s.row, { height: 44, gap: 6 }]} onPress={() => open("mode")}>
            {dispatchMode === "chat" ? <Talk size={16} color={theme.text} /> : <Zap size={16} color={theme.text} />}
            {width > 315 && <Text style={[s.label, { color: theme.text }]}>{dispatchMode === "chat" ? "群内讨论" : "立即开工"}</Text>}
            <ChevronDown color={theme.textSecondary} size={14} />
          </PressableScale>
          {!compact && <View style={s.fill} />}
          <View style={s.icon}>{canPause && <CircleButton icon={CircleStop} label="停止计划" disabled={sending} onPress={() => open("stop")} />}</View>
          <PressableScale accessibilityLabel={room.retrying ? "重新发送" : "发送群消息"} disabled={sending || !draft.trim()} onPress={() => room.retrying ? open("resend") : void handleSend()}
            style={[s.icon, { backgroundColor: draft.trim() ? theme.accent : theme.bgSubtle, borderRadius: 22 }]}>
            {sending ? <ActivityIndicator color={draft.trim() ? theme.bg : theme.text} /> : <ArrowUp size={21} color={draft.trim() ? theme.accentContrast : theme.textTertiary} />}
          </PressableScale>
        </View>
      </View> : <Button label="仅可查看 · 群成员" variant="ghost" onPress={() => open("members")} />}
    </KeyboardViewport>
    <RoomPanels room={room} panel={panel} change={setPanel} source={messages.find(m => m.id === source)} author={author}
      choose={choose} current={current} statuses={activeMembers} canPause={canPause} mention={mention} focus={focus} info={info}
      jump={id => {
        const index = messages.findIndex(m => m.id === id);
        if (index < 0) return;
        room.detach();
        target.current = index;
        listRef.current?.scrollToIndex({ index, viewPosition: .35, animated: !reduced });
      }} />
  </Screen>;
}
