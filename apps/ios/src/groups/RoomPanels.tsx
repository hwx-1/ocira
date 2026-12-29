import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";
import { ActivityIndicator, Keyboard, ScrollView, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { Activity, AtSign, Bell, BellOff, BookOpen, Check, Circle, CircleCheck, CircleHelp, Copy, FileCode2, Folder, ListChecks, MessageCircle, MessagesSquare, Pencil, Reply, Search, SquarePen, UsersRound, Zap } from "lucide-react-native";
import { BotAvatar } from "@/components/BotAvatar";
import { ListRow } from "@/components/ChatChrome";
import { Markdown } from "@/components/Markdown";
import { Banner, Button, EmptyState, Field, PressableScale, Sheet } from "@/components/ui";
import type { useGroupRoom } from "@/groups/useGroupRoom";
import { formatRelativeTime } from "@/lib/format";
import { prefs } from "@/lib/storage";
import type { MobileGroupMemberStatus, MobileGroupMessageView, MobileGroupThread } from "@/lib/types";
import { useSheetExit } from "@/navigation/useSheetExit";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { bodyOf, states, timeOf, type Panel } from "./message";
import { Caption, MemberRow, SearchField, layout as s } from "./Rows";

const titles = {
  resend: "重新发送消息？", details: "群资料", rules: "群规范", progress: "执行进度", members: "群成员", member: "成员资料", rename: "修改群名称",
  notify: "接收哪些群消息？", find: "查找消息", files: "文件变更", threads: "群内对话", new: "新建独立对话",
  mention: "提及成员", mode: "协作方式", message: "消息操作", stop: "停止当前计划？", decision: "确认方案", reject: "驳回这项方案？"
};
const notices = [["全部消息", Bell], ["仅提及我", AtSign], ["静音", BellOff]] as const;
const pages: Panel[] = ["details", "rules", "progress", "member", "find", "files"];

type Props = {
  room: ReturnType<typeof useGroupRoom>; panel?: Panel; change: (p?: Panel) => void; source?: MobileGroupMessageView;
  author: (m: MobileGroupMessageView) => string; choose: (id: string) => void; current?: MobileGroupThread;
  statuses: MobileGroupMemberStatus[]; canPause: boolean; mention: (name: string) => void; focus: (pos?: number) => void;
  info: (text: string) => void; jump: (id: number) => void;
};

export function RoomPanels({ room, panel, change, source, author, choose, current, statuses, canPause, mention, focus, info, jump }: Props) {
  const { theme } = useTheme();
  const router = useRouter();
  const { active, request, tasks, archivedTasks } = useRemote();
  const { group, bots, manage, grants, threads, pendingGates, resolvingGateId, handleResolveGate, visibleMessages, draft, sending } = room;
  const groupId = group!.id;
  const [history, setHistory] = useState<Panel[]>([]);
  const [person, setPerson] = useState("");
  const [value, setValue] = useState("");
  const [rules, setRules] = useState<string>();
  const [notice, setNotice] = useState(2);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState<{ id: string; option?: string }>();
  const storage = "group-notify:" + active?.pairingId + ":" + groupId;
  const close = () => { Keyboard.dismiss(); setHistory([]); change(); setValue(""); setDecision(undefined); setError(""); };
  const { leave, onDismiss } = useSheetExit(close);
  const show = (next: Panel) => {
    Keyboard.dismiss();
    if (panel) setHistory(h => [...h, panel]);
    setError("");
    setValue(next === "rename" ? group!.name : "");
    change(next);
  };
  const back = () => {
    Keyboard.dismiss();
    setError("");
    setValue("");
    change(history.at(-1));
    setHistory(h => h.slice(0, -1));
  };
  useEffect(() => {
    let live = true;
    void prefs.get(storage, 2).then(n => { if (live && notices[n]) setNotice(n); });
    return () => { live = false; };
  }, [storage]);
  useEffect(() => {
    if (panel !== "rules" || !manage) return;
    let live = true;
    setRules(undefined);
    void request<{ content: string }>("group.soul.get", { groupId }).then(res => {
      if (live) setRules(res.content || "还没有设置群规范。");
    }).catch(e => { if (live) setRules(String(e)); });
    return () => { live = false; };
  }, [panel, groupId, manage, request]);
  const save = async () => {
    if (busy || !manage || sending) return;
    setBusy(true);
    try {
      if (panel === "rename") {
        await request("group.rename", { groupId, name: value.trim() });
        void room.load();
        back();
      } else {
        const row = await request<{ id: string }>("group.thread.create", { groupId, title: value.trim() || undefined });
        leave(() => choose(row.id));
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  // Lock the displayed decision, even if another request arrives before the tap.
  useEffect(() => {
    if (panel === "decision" && !decision && pendingGates.length) setDecision({ id: pendingGates[0].id });
  }, [panel, decision, pendingGates]);
  const gate = decision ? pendingGates.find(g => g.id === decision.id) : pendingGates[0];
  const selected = gate?.options.find(o => o.key === decision?.option);
  const solve = async (reject: boolean) => {
    if (!gate || busy || resolvingGateId || !grants.decide) return;
    if (await handleResolveGate(gate.id, reject ? "rejected" : "resolved", reject ? undefined : selected?.key)) {
      close();
      info(reject ? "方案已驳回" : "方案已确认");
    }
  };
  const statusOf = (id: string) => statuses.find(st => st.botId === id);
  const memberInfo = (id: string) => {
    const st = statusOf(id);
    const state = st ? states[st.status] ?? st.status : "空闲";
    return !bots[id]?.enabled ? "已停用" : group?.coordinatorBotId === id ? "总控 · " + state : state;
  };
  const completed = room.steps.filter(step => step.status === "completed").length;
  const taskIds = new Set([...statuses, ...visibleMessages, ...room.steps].flatMap(m => m.taskId ? [m.taskId] : []));
  const related = [...tasks, ...archivedTasks].filter(t => taskIds.has(t.id));
  const navigate = (id: string, files = false) => leave(() => router.push({ pathname: files ? "/changes/[id]" : "/task/[id]", params: { id } }));
  const search = value.trim().toLowerCase();
  const matches = panel === "find" ? visibleMessages.filter(m => bodyOf(m) && (bodyOf(m) + " " + author(m)).toLowerCase().includes(search)).reverse() : [];
  const copy = async (text: string) => {
    try { if (!await Clipboard.setStringAsync(text)) throw new Error(); close(); info("已复制消息"); }
    catch { setError("复制失败，请长按选择文字"); }
  };
  const page = !!panel && pages.includes(panel);
  const blocked = busy || !!resolvingGateId;
  const muted = { color: theme.textSecondary };
  const main = { color: theme.text };
  const action = (title: string, onPress: () => void, disabled = false) => <View style={s.footer}>
    <Button size="lg" label={title} onPress={onPress} disabled={disabled} loading={blocked} /></View>;
  return <Sheet visible={!!panel} onClose={close} onDismiss={onDismiss} page={page} centered={panel === "stop" || panel === "reject" || panel === "resend"}
    dismissible={!blocked} onBack={history.length ? back : undefined} title={panel ? titles[panel] : ""} art="team">
    <ScrollView style={page ? s.fill : undefined} keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled" contentContainerStyle={s.content}>
      {error || ((panel === "decision" || panel === "reject") && room.error) ? <Banner text={error || room.error!} /> : null}
      {panel === "details" && group && <>
        <View style={{ alignItems: "center", marginVertical: 20, gap: 12 }}>
          <View style={s.row}>{group.memberIds.slice(0, 5).map(id => <BotAvatar key={id} avatar={bots[id]?.avatar} size={44} style={{ borderRadius: 22 }} />)}</View>
          <PressableScale disabled={!manage} style={s.row} onPress={() => show("rename")} accessibilityLabel="修改群名称">
            <Text numberOfLines={2} style={[s.title, main, { fontSize: 22, flexShrink: 1 }]}>{group.name}</Text>{manage && <Pencil size={16} color={theme.textSecondary} />}
          </PressableScale>
          <Text style={[s.caption, muted]}>{[group.projectName || group.projectPath, group.isolation === "local" ? "本地项目" : "独立工作树"].filter(Boolean).join(" · ")}</Text>
        </View>
        <ListRow title="群成员" icon={UsersRound} time={group.memberIds.length + " 位"} chevron hideBorder={false} onPress={() => show("members")} />
        {manage && <ListRow title="群内对话" icon={MessagesSquare} time={current?.title?.slice(0, 12)} chevron hideBorder={false} onPress={() => show("threads")} />}
        {manage && <ListRow title="群规范" icon={BookOpen} chevron hideBorder={false} onPress={() => show("rules")} />}
        <ListRow title="项目文件" icon={Folder} time={group.projectName} chevron hideBorder={false} onPress={() => show("files")} />
        <ListRow title="执行进度" icon={ListChecks} chevron hideBorder={false} onPress={() => show("progress")} />
        {!!pendingGates.length && <ListRow title="确认方案" icon={CircleHelp} time={String(pendingGates.length)} chevron hideBorder={false} onPress={() => show("decision")} />}
        <ListRow title="查找消息" icon={Search} chevron hideBorder={false} onPress={() => show("find")} />
        <ListRow title="群通知" icon={Bell} time={notices[notice][0]} chevron onPress={() => show("notify")} />
      </>}
      {panel === "notify" && <>
        {notices.map(([title, icon], i) => <ListRow title={title} icon={icon} key={title} right={notice === i && <Check size={19} color={theme.text} />}
          hideBorder={false} onPress={() => { setNotice(i); void prefs.set(storage, i); back(); }} />)}
        <Text style={[s.caption, muted, { marginTop: 12 }]}>手机与电脑保持连接时，接收主对话的后台提醒。请在系统设置中允许通知。</Text>
      </>}
      {panel === "rules" && (rules === undefined ? <ActivityIndicator color={theme.text} /> : <Markdown content={rules} />)}
      {(panel === "members" || panel === "mention") && group && <>
        {panel === "members" ? <Caption title={group.memberIds.length + " 位成员"} action={manage ? "查看规范" : undefined} onPress={() => history.at(-1) === "rules" ? back() : show("rules")} />
          : <ListRow title="所有人" icon={UsersRound} chevron hideBorder={false} onPress={() => leave(() => mention("所有人"))} />}
        {group.memberIds.map(id => <MemberRow key={id} bot={bots[id]} name={bots[id]?.name || id} info={memberInfo(id)} disabled={panel === "mention" && !bots[id]?.enabled}
          onPress={() => {
            if (panel === "mention") leave(() => mention(bots[id].name));
            else { setPerson(id); show("member"); }
          }} />)}
      </>}
      {panel === "member" && <>
        <View style={{ alignItems: "center", gap: 13, paddingVertical: 40 }}>
          <BotAvatar avatar={bots[person]?.avatar} size={80} style={{ borderRadius: 40 }} />
          <Text style={[s.title, main, { fontSize: 22 }]}>{bots[person]?.name ?? person}</Text>
          <Text style={[s.text, muted]}>{memberInfo(person)}</Text>
        </View>
        <Caption title="当前状态" />
        <ListRow title={memberInfo(person)} icon={Activity} chevron hideBorder={false} onPress={() => show("progress")} />
        <ListRow title="所在群聊" time={group?.name} icon={UsersRound} onPress={close} chevron />
      </>}
      {panel === "threads" && threads.map(t => <ListRow key={t.id} title={t.title || "主对话"} icon={MessageCircle} disabled={sending}
        subtitle={formatRelativeTime(t.updatedAt)} chevron={current?.id !== t.id} right={current?.id === t.id && <Check size={18} color={theme.text} />}
        hideBorder={false} onPress={() => current?.id === t.id ? close() : leave(() => choose(t.isDefault ? "" : t.id))} />)}
      {(panel === "rename" || panel === "new") && <>
        <Text style={[s.text, muted, { marginBottom: 16 }]}>{panel === "new" ? "成员和项目保持不变，新话题的消息记录会单独保存。" : "群成员都能看到修改后的名称。"}</Text>
        <Field value={value} placeholder={panel === "rename" ? "群名称" : "对话标题（选填）"} onChangeText={setValue} maxLength={60} />
      </>}
      {panel === "mode" && (["chat", "task"] as const).map(mode => <ListRow key={mode} title={mode === "chat" ? "群内讨论" : "立即开工"}
        icon={mode === "chat" ? MessageCircle : Zap} subtitle={mode === "chat" ? "讨论需求，先听听团队意见。" : "将消息作为任务派给团队。"}
        right={room.dispatchMode === mode && <Check color={theme.text} size={18} />} hideBorder={false}
        onPress={() => { room.setDispatchMode(mode); leave(() => focus()); }} />)}
      {panel === "find" && <>
        <SearchField query={value} change={setValue} placeholder="搜索作者或消息" />
        <Caption title={search ? "找到 " + matches.length + " 条消息" : "最近的消息 · 最多 200 条"} />
        {matches.map(m => <ListRow key={m.id} title={author(m)} time={timeOf(m.createdAt)} subtitle={bodyOf(m)} hideBorder={false} onPress={() => leave(() => jump(m.id))} />)}
      </>}
      {panel === "message" && (source && bodyOf(source) ? <>
        {grants.send && <ListRow title="引用回复" icon={Reply} hideBorder={false} onPress={() => {
          const next = "> " + author(source) + "：" + bodyOf(source).slice(0, 260).replace(/\n/g, "\n> ") + "\n\n" + draft;
          if (next.length > 4000) { setError("草稿过长，请先缩短消息。"); return; }
          room.setDraft(next); leave(() => focus(next.length));
        }} />}
        <ListRow title="复制消息" icon={Copy} hideBorder={false} onPress={() => void copy(bodyOf(source))} />
        {source.taskId && <ListRow title="查看关联任务" icon={ListChecks} hideBorder={false} onPress={() => navigate(source.taskId!)} />}
        {manage && <ListRow title="新建独立对话" icon={SquarePen} disabled={sending} onPress={() => show("new")} />}
      </> : <Text style={[s.text, muted]}>消息已撤回或不可用</Text>)}
      {panel === "decision" && gate && <>
        <Caption title={(gate.botId && bots[gate.botId]?.name || "团队") + "提交"} action={pendingGates.length > 1 ? (pendingGates.indexOf(gate) + 1) + " / " + pendingGates.length + "  ›" : undefined}
          onPress={() => setDecision({ id: pendingGates[(pendingGates.indexOf(gate) + 1) % pendingGates.length].id })} />
        <Text style={[s.title, main, { fontSize: 21, lineHeight: 30, marginVertical: 15 }]}>{gate.question}</Text>
        {gate.options.map(o => {
          const checked = selected?.key === o.key;
          const Icon = checked ? CircleCheck : Circle;
          return <PressableScale key={o.key} accessibilityRole="radio" accessibilityState={{ checked }} disabled={blocked || !grants.decide}
            onPress={() => setDecision({ id: gate.id, option: o.key })} style={[s.row, { paddingVertical: 15, minHeight: 76, gap: 14, borderBottomColor: theme.border, borderBottomWidth: StyleSheet.hairlineWidth }]}>
            <Icon size={21} color={checked ? theme.text : theme.textTertiary} />
            <View style={[s.fill, { gap: 6 }]}><Text style={[s.title, main]}>{o.label}</Text>{!!o.description && <Text style={[s.text, muted, { fontSize: 14 }]}>{o.description}</Text>}</View>
          </PressableScale>;
        })}
        {!grants.decide && <Text style={[s.text, muted]}>仅可查看，请在电脑上确认。</Text>}
      </>}
      {((panel === "decision" || panel === "reject") && !gate) && <Text style={[s.text, muted]}>这项方案已处理。</Text>}
      {panel === "resend" && <>
        <Text style={[s.text, muted, { marginBottom: 16 }]}>上次发送没有收到回执。请先确认群里是否已经收到这条消息。</Text>
        <Button label="重新发送" disabled={!room.retrying || sending} onPress={() => { close(); void room.handleSend(); }} />
        <Button label="取消" variant="ghost" onPress={close} />
      </>}
      {(panel === "stop" || (panel === "reject" && gate)) && <>
        <Text style={[s.text, muted, { marginBottom: 16 }]}>{panel === "stop" ? "正在执行的步骤会被中断。已完成的工作和群聊记录都会保留。" : "这项方案将停止等待。你可以在群里说明调整意见，再请团队提交。"}</Text>
        <Button variant="danger" label={panel === "stop" ? "停止执行" : "确认驳回"} disabled={blocked || (panel === "stop" && (!canPause || sending))}
          onPress={() => { if (panel === "stop") { close(); void room.handleSend(true); } else void solve(true); }} />
        <Button label="取消" variant="ghost" disabled={blocked} onPress={history.length ? back : close} />
      </>}
      {panel === "progress" && <>
        <Caption title="团队执行进度" />
        <Text style={[s.title, main, { fontSize: 22, lineHeight: 30 }]}>{current?.title || group?.name}</Text>
        {room.steps.length > 0 && <>
          <Caption title={"已完成 " + completed + " / " + room.steps.length} />
          <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: room.steps.length, now: completed }}
            style={{ height: 4, backgroundColor: theme.bgHover, borderRadius: 2, marginBottom: 14 }}>
            <View style={{ width: `${100 * completed / room.steps.length}%`, backgroundColor: theme.text, height: 4, borderRadius: 2 }} />
          </View>
          {room.steps.map(step => <ListRow key={step.id} title={step.title} icon={step.status === "completed" ? CircleCheck : Circle}
            time={states[step.status] || step.status} subtitle={step.botId ? bots[step.botId]?.name : undefined} hideBorder={false}
            chevron={!!step.taskId} onPress={step.taskId ? () => navigate(step.taskId!) : undefined} />)}

        </>}
        {!room.steps.length && statuses.map(st => <MemberRow key={st.botId} bot={bots[st.botId]} info={states[st.status] ?? st.status}
          onPress={st.taskId ? () => navigate(st.taskId!) : undefined} />)}
        <ListRow title="文件变更" icon={FileCode2} time={related.length + " 项任务"} chevron hideBorder={false} onPress={() => show("files")} />
        {grants.send && <ListRow title="在群里补充要求" icon={Reply} chevron onPress={() => leave(() => focus())} />}
        {!!related.length && <Caption title="关联任务" />}
      </>}
      {(panel === "files" || panel === "progress") && related.map(t => <ListRow key={t.id} title={t.title || t.prompt} hideBorder={false} chevron
        icon={panel === "files" ? FileCode2 : ListChecks} subtitle={t.branchName || t.workspacePath} onPress={() => navigate(t.id, panel === "files")} />)}
      {panel === "files" && !related.length && <EmptyState icon={FileCode2} title="当前对话暂无文件变更" subtitle="关联任务的变更会显示在这里。" />}
    </ScrollView>
    {panel === "decision" && gate && grants.decide && <View style={[s.row, s.footer]}>
      <Button label="驳回" variant="ghost" disabled={blocked} onPress={() => { setDecision({ id: gate.id, option: selected?.key }); show("reject"); }} />
      <View style={s.fill}><Button label={selected || !gate.options.length ? "确认并继续" : "确认选择"} size="lg" disabled={blocked || (!!gate.options.length && !selected)}
        loading={blocked} onPress={() => void solve(false)} /></View>
    </View>}
    {panel === "threads" && action("新建独立对话", () => show("new"), sending)}
    {panel === "new" && action("开始新对话", () => void save(), !manage || sending)}
    {panel === "rename" && action("保存", () => void save(), !manage || !value.trim() || sending)}
    {panel === "member" && grants.send && action("在群里提及", () => leave(() => mention(bots[person].name)), !bots[person]?.enabled)}
    {panel === "progress" && canPause && action("停止执行", () => show("stop"), sending)}
    {panel === "rules" && action("查看成员", () => history.at(-1) === "members" ? back() : show("members"))}
  </Sheet>;
}
