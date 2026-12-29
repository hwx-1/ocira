import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Keyboard, ScrollView, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { Check, Folder, Info, UserPlus } from "lucide-react-native";
import { ListRow, TopBar } from "@/components/ChatChrome";
import { Banner, Button, EmptyState, Field, Screen, Sheet } from "@/components/ui";
import { KeyboardViewport } from "@/navigation/KeyboardViewport";
import type { MobileBotInfo } from "@/lib/types";
import { useRemote } from "@/state/remote";
import { useTheme } from "@/theme/ThemeProvider";
import { Caption, MemberRow, SearchField, layout as s } from "../src/groups/Rows";

export default function CreateRoute() {
  const { active } = useRemote();
  return <Create key={active?.pairingId} />;
}

function Create() {
  const router = useRouter();
  const { request, projects, peerOnline, capabilities } = useRemote();
  const { theme } = useTheme();
  const enabled = peerOnline && capabilities.includes("remote.groups.manage.v1");
  const [bots, setBots] = useState<MobileBotInfo[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [query, setQuery] = useState("");
  const [panel, setPanel] = useState<"members" | "project" | "remove">();
  const [remove, setRemove] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const project = projects.find(p => p.path === path) ?? (!path && projects.length === 1 ? projects[0] : undefined);
  const members = bots.filter(bot => selected.includes(bot.id));
  const close = () => { setPanel(undefined); setQuery(""); };
  const back = () => router.canGoBack() ? router.back() : router.replace("/(tabs)/groups");
  const load = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    setError("");
    try {
      const available = await request<MobileBotInfo[]>("bot.list", { available: true });
      if (mounted.current) setBots(available.filter(bot => bot.enabled));
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, [request, enabled]);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => { mounted.current = false; };
  }, [load]);
  const create = async () => {
    if (!enabled || !project || busy || !members.length || !name.trim()) return;
    Keyboard.dismiss();
    setBusy(true);
    try {
      const { id } = await request<{ id: string }>("group.create", { name: name.trim(), projectPath: project.path, memberIds: members.map(m => m.id) });
      if (mounted.current) router.replace({ pathname: "/group/[id]", params: { id, created: "1" } });
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); setBusy(false); }
  };
  const pick = () => { Keyboard.dismiss(); setPending(selected); setPanel("members"); };
  return <Screen bottomInset>
    <TopBar title="新建群聊" onBack={back} bordered />
    <KeyboardViewport bottomInset style={s.fill}>
      <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" contentContainerStyle={[s.content, { paddingTop: 24, gap: 10 }]}>
        {!enabled && <Banner text={peerOnline ? "请在电脑上开启群聊管理权限" : "电脑暂时离线"} />}
        {!!error && <Banner text={error} onDismiss={() => setError("")} />}
        <Field label="群名称" placeholder="输入群名称" maxLength={60} value={name} onChangeText={setName} returnKeyType="done" />
        <ListRow title="所属项目" icon={Folder} chevron time={project?.name ?? "请选择"} hideBorder={false}
          onPress={() => { Keyboard.dismiss(); setPanel("project"); }} />
        <Caption title={"成员" + (members.length ? " · " + members.length : "")} action="添加成员" onPress={pick} />
        {loading ? <ActivityIndicator color={theme.text} /> : !bots.length ? <EmptyState icon={UserPlus} title="暂无可用成员"
          subtitle="请在电脑上启用 Bot 并开放其项目。" actionLabel="重新加载" onAction={() => void load()} /> :
          members.map(bot => <MemberRow key={bot.id} bot={bot} onPress={() => { setRemove(bot.id); setPanel("remove"); }} />)}
        <View style={s.row}><Info size={16} color={theme.textTertiary} />
          <Text style={[s.fill, s.caption, { color: theme.textSecondary }]}>总控负责协调团队，其他成员按分工参与。</Text></View>
      </ScrollView>
      <View style={s.footer}><Button size="lg" label="创建群聊" onPress={() => void create()} loading={busy}
        disabled={!enabled || !project || !name.trim() || !members.length || loading} /></View>
    </KeyboardViewport>
    <Sheet visible={!!panel} art="team" onClose={close} page={panel === "members"} centered={panel === "remove"}
      title={panel === "project" ? "选择项目" : panel === "remove" ? "移除这位成员？" : "添加成员"}>
      {panel === "remove" ? <View style={s.content}>
        <Button label="移除" variant="danger" onPress={() => { setSelected(selected.filter(id => id !== remove)); close(); }} />
        <Button variant="ghost" label="取消" onPress={close} /></View> : <>
        <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="interactive" contentContainerStyle={s.content}>
          <SearchField query={query} change={setQuery} placeholder={panel === "members" ? "搜索成员" : "搜索项目"} />
          {panel === "members" ? bots.filter(b => b.name.toLowerCase().includes(query.trim().toLowerCase())).map(bot =>
            <MemberRow key={bot.id} bot={bot} selected={pending.includes(bot.id)} disabled={pending.length >= 50 && !pending.includes(bot.id)}
              onPress={() => setPending(pending.includes(bot.id) ? pending.filter(id => id !== bot.id) : [...pending, bot.id])} />) :
            projects.filter(p => p.name.toLowerCase().includes(query.trim().toLowerCase())).map(p =>
              <ListRow key={p.path} title={p.name} subtitle={p.path} icon={Folder} hideBorder={false}
                right={project?.path === p.path && <Check color={theme.text} size={18} />} onPress={() => { setPath(p.path); close(); }} />)}
          {panel === "project" && !projects.length && <EmptyState icon={Folder} title="暂无已开放项目" subtitle="请先在电脑上选择允许远程访问的项目。" />}
        </ScrollView>
        {panel === "members" && <View style={s.footer}><Button label={"完成（" + pending.length + "）"} size="lg" onPress={() => { setSelected(pending); close(); }} /></View>}
      </>}
    </Sheet>
  </Screen>;
}
