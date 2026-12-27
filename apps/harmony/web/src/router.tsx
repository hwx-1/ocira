import React, { Children, createContext, useContext, useEffect, useSyncExternalStore, type ReactElement, type ReactNode } from "react";
import { Pressable, View, Text } from "react-native-web";
import type { TextStyle, ViewStyle } from "react-native";
import TabLayout from "../../../mobile/app/(tabs)/_layout";
import Chat from "../../../mobile/app/(tabs)/index";
import Groups from "../../../mobile/app/(tabs)/groups";
import GroupRoom from "../../../mobile/app/group/[id]";
import Tasks from "../../../mobile/app/(tabs)/tasks";
import Settings from "../../../mobile/app/(tabs)/settings";
import Terminals from "../../../mobile/app/(tabs)/terminals";
import History from "../../../mobile/app/chats";
import Computer from "../../../mobile/app/computer";
import Login from "../../../mobile/app/login";
import Memories from "../../../mobile/app/memories";
import Pair from "../../../mobile/app/pair";
import CloudTask from "../../../mobile/app/cloud-task/[deviceId]/[taskId]";
import Task from "../../../mobile/app/task/[id]";
import Terminal from "../../../mobile/app/terminal/[id]";
import { useSession } from "../../../mobile/src/state/session";
import { invoke, listen } from "./bridge";
import { Keyboard, useKeyboardVisible } from "./native";

// Files stay owned by apps/mobile. Paths and ids are kept in memory; neither
// a task id nor any pairing state belongs in a rawfile URL.
const tabs = { index: Chat, tasks: Tasks, groups: Groups, settings: Settings, terminals: Terminals };
const pages = {
  "/login": Login,
  "/chats": History,
  "/computer": Computer,
  "/memories": Memories,
  "/pair": Pair,
  "/task/[id]": Task,
  "/group/[id]": GroupRoom,
  "/terminal/[id]": Terminal,
  "/cloud-task/[deviceId]/[taskId]": CloudTask
};
type Params = Record<string, string | undefined>;
type Target = string | { pathname: string; params?: Params };
type Tab = keyof typeof tabs;
type Route = { tab?: Tab; path: string; params: Params; key: number };
let nextKey = 0;
function resolve(target: Target): Route {
  const { pathname, params = {} } = typeof target === "string" ? { pathname: target } : target;
  const name = pathname.replace(/^\/(?:\(tabs\)(?:\/|$))?/, "") || "index";
  const tab = Object.hasOwn(tabs, name) ? name as Tab : undefined;
  if (!tab && !Object.hasOwn(pages, pathname)) throw new Error("未知路由 " + pathname);
  return { path: tab ? "/(tabs)/" + tab : pathname, params, key: ++nextKey, tab };
}
let stack = [resolve("/")];
const subscribers = new Set<() => void>();
function update(routes: Route[]) {
  stack = routes;
  for (const callback of subscribers) callback();
}
function subscribe(callback: () => void) {
  subscribers.add(callback);
  return () => { subscribers.delete(callback); };
}
function useRoutes() { return useSyncExternalStore(subscribe, () => stack); }
function activate(route: Route) {
  // An identical notification or double tap must not add an invisible second
  // copy of a detail screen (or attach a second terminal).
  const current = stack.at(-1)!;
  if (!route.tab || route.tab === "terminals") {
    if (current.path === route.path && current.params.id === route.params.id &&
      current.params.deviceId === route.params.deviceId && current.params.taskId === route.params.taskId) {
      return update([...stack.slice(0, -1), { ...route, key: current.key }]);
    }
    // The terminal list has no bottom tab of its own. Keep the source task
    // mounted so a back gesture returns to its exact draft and scroll position.
    return update([...stack, route]);
  }
  const base = stack[0];
  // Retain tab drafts and running streams across every navigation except logout.
  update([{ ...route, key: base.tab ? base.key : route.key }]);
}
function back() {
  if (stack.length > 1) update(stack.slice(0, -1));
  else if (stack[0].tab && stack[0].tab !== "index") activate(resolve("/"));
  else void invoke("app.minimize").catch(() => {});
}
const router = {
  push: (target: Target) => activate(resolve(target)),
  navigate: (target: Target) => activate(resolve(target)),
  dismissTo: (target: Target) => activate(resolve(target)),
  replace(target: Target) {
    const route = resolve(target);
    if (route.path === "/login") return update([route]);
    if (route.tab) return activate(route);
    update([...stack.slice(0, -1), route]);
  },
  canGoBack: () => stack.length > 1 || Boolean(stack[0].tab && stack[0].tab !== "index"),
  back,
  setParams(params: Params) {
    const current = stack[stack.length - 1];
    update([...stack.slice(0, -1), { ...current, params: { ...current.params, ...params } }]);
  }
};
const Current = createContext({ route: stack[0], focused: true });
export const useRouter = () => router;
export const useSegments = () => useRoutes().at(-1)!.path.split("/").slice(1);
export const useRootNavigationState = () => ({ key: "root" });
export const useLocalSearchParams = () => useContext(Current).route.params;
export function useFocusEffect(effect: () => void | (() => void)) {
  const { focused } = useContext(Current);
  useEffect(() => { if (focused) return effect(); }, [focused, effect]);
}

listen("back", () => {
  const skip = document.querySelector<HTMLElement>('[aria-label="跳过欢迎动画"]');
  if (skip) return skip.click();
  if (Keyboard.isVisible() && document.activeElement?.matches("input, textarea, [contenteditable=true]")) {
    return (document.activeElement as HTMLElement).blur();
  }
  if (document.querySelector('[role="dialog"]')) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  } else back();
});

// Only allow navigation, never commands or arbitrary query/URL parameters.
// Keep the last cold-launch destination until the shared login gate opens.
function parseLink(value: unknown): Target | undefined {
  if (typeof value !== "string" || value.length > 1024) return;
  if (/^\/(tasks|terminals|settings|computer|pair|memories|chats)?$/.test(value)) return value;
  const detail = /^\/(task|terminal)\/([\w-]{1,192})$/.exec(value);
  if (detail) return { pathname: "/" + detail[1] + "/[id]", params: { id: detail[2] } };
  const cloud = /^\/cloud-task\/([\w-]{1,192})\/([\w-]{1,192})$/.exec(value);
  if (cloud) return {
    pathname: "/cloud-task/[deviceId]/[taskId]", params: { deviceId: cloud[1], taskId: cloud[2] }
  };
}

let pendingLink: Target | undefined;
listen("deeplink", value => {
  const target = parseLink(value);
  if (!target) return;
  pendingLink = target;
  update([...stack]);
});

export function Stack({ screenOptions }: { screenOptions: { contentStyle: ViewStyle } }) {
  const routes = useRoutes();
  const { session } = useSession();
  const login = routes[0].path === "/login";
  useEffect(() => {
    if (!session || login || !pendingLink) return;
    const target = pendingLink;
    pendingLink = undefined;
    router.push(target);
  }, [routes, session, login]);
  const depth = React.useRef(routes.length);
  const returning = depth.current > routes.length;
  React.useLayoutEffect(() => { depth.current = routes.length; }, [routes.length]);
  // Never mount protected screens before the shared login redirect.
  if (session ? login : !login) return null;
  return <View style={[{ flex: 1 }, screenOptions.contentStyle]}>
    {routes.map((route, i) => {
      const Page = route.tab ? TabLayout : pages[route.path as keyof typeof pages];
      const focused = i === routes.length - 1;
      return <Current.Provider key={route.key} value={{ route, focused }}>
        <div hidden={!focused} className="route" data-route={route.path}
          data-depth={i > 0 ? "detail" : "root"} data-motion={focused && returning ? "return" : undefined}><Page /></div>
      </Current.Provider>;
    })}
  </View>;
}

interface TabProps {
  name: Tab; options: { href?: null; title: string; tabBarIcon: (state: { focused: boolean }) => ReactNode; tabBarBadge?: string | number };
}
interface Options {
  tabBarHideOnKeyboard?: boolean;
  tabBarStyle: ViewStyle; tabBarBadgeStyle: TextStyle; tabBarLabelStyle: TextStyle;
  tabBarActiveTintColor: string; tabBarInactiveTintColor: string;
}
export function Tabs({ children, screenOptions: theme }: { children: ReactNode; screenOptions: Options }) {
  const { route, focused } = useContext(Current);
  const active = route.tab!;
  const hideTabs = useKeyboardVisible() && theme.tabBarHideOnKeyboard;
  const [visited, setVisited] = React.useState<Tab[]>([active]);
  if (!visited.includes(active)) setVisited([...visited, active]);
  return <>
    {visited.map(name => {
      const Page = tabs[name];
      const isActive = name === active;
      return <Current.Provider key={name} value={{ route: isActive ? route : { ...route, tab: name, params: {} }, focused: isActive && focused }}>
        <div hidden={!isActive} className="route"><Page /></div>
      </Current.Provider>;
    })}
    <View accessibilityRole="tablist" style={[theme.tabBarStyle, { flexDirection: "row" }, hideTabs && { display: "none" }]}>
      {Children.map(children as ReactElement<TabProps>[], child => {
        if (!child) return null;
        const { name, options } = child.props;
        if (options.href === null) return null;
        const selected = name === active;
        return <Pressable key={name} accessibilityRole="tab" accessibilityLabel={options.title}
          accessibilityState={{ selected }} onPress={() => router.navigate("/(tabs)/" + name)}
          style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <View>
            {options.tabBarIcon({ focused: selected })}
            {options.tabBarBadge ? <Text style={[theme.tabBarBadgeStyle, {
              position: "absolute", right: -4, top: -2, borderRadius: 9, minWidth: 16, paddingHorizontal: 3, textAlign: "center"
            }]}>{options.tabBarBadge}</Text> : null}
          </View>
          <Text style={[theme.tabBarLabelStyle, { color: selected ? theme.tabBarActiveTintColor : theme.tabBarInactiveTintColor }]}>{options.title}</Text>
        </Pressable>;
      })}
    </View>
  </>;
}
Tabs.Screen = function Screen(_: TabProps) { return null; };
