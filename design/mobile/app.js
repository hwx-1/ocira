/* ocira mobile design atlas — ChatGPT-aligned visual system, prototype data and interactions */
(() => {
  "use strict";

  const icon = (name, extra = "") =>
    `<svg class="icon ${extra}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);

  const imgMark = (cls = "") => `<img class="${cls}" src="assets/ocira-icon.png" alt="ocira" />`;

  const screens = [
    {
      id: "login", no: "01", name: "登录", group: "入门与连接", category: "entry", route: "/login",
      desc: "对齐 Codex 登录页：邮箱或手机号加「继续」，「或」分隔后是带品牌图标的登录方式；整张卡片为毛玻璃，背景色块缓慢流动。",
      notes: ["每种登录方式都有对应图标：邮箱、手机号、Google、Apple、Microsoft、GitHub。", "毛玻璃只用在登录卡片，登录后回到纯白界面。", "动效只有三处：背景色块漂移、卡片入场、步骤切换；开启「减弱动态效果」后全部静止。"],
      components: ["毛玻璃卡片", "品牌图标按钮", "输入框", "主按钮", "分隔线"],
      states: [["切换验证码步骤", "login-code"], ["切换手机号登录", "login-phone"], ["填入演示验证码", "fill-code"]]
    },
    {
      id: "pair", no: "02", name: "配对桌面端", group: "入门与连接", category: "entry", route: "/pair",
      desc: "扫码或粘贴配对链接。取景框使用与 ChatGPT 代码块一致的深色表面，页面其余部分保持纯白。",
      notes: ["深色只用于取景框与代码，不扩散到整页。", "相机权限被拒绝时可改用剪贴板链接。", "安全说明用正文段落表达，不使用彩色卡片。"],
      components: ["顶部栏", "扫码器", "主按钮", "输入框", "说明文字"],
      states: [["模拟扫码成功", "simulate-pair"]]
    },
    {
      id: "home", no: "03", name: "首页", group: "任务与对话", category: "work", route: "/(tabs)/index",
      desc: "对齐 ChatGPT 新版首页：居中问候、细分隔线、无卡片的建议列表、底部输入器与纯图标 Tab。",
      notes: ["整页只有白底、墨黑文字和灰色辅助信息，没有卡片与色块。", "待审批排在建议之前，设备状态作为一行上下文。", "顶部只有圆形侧栏按钮与「新建 / 更多」胶囊按钮。"],
      components: ["圆形按钮", "问候语", "列表行", "输入器", "图标 Tab"],
      states: [["展开设备与任务", "toggle-device"], ["处理待审批", "open-approval"], ["打开历史抽屉", "open-history"], ["展开输入工具", "toggle-tools"]]
    },
    {
      id: "chat", no: "04", name: "云端对话", group: "任务与对话", category: "work", route: "/(tabs)/index · conversation",
      desc: "对齐 ChatGPT 对话流：用户消息为浅蓝气泡，助手回复为白底全宽正文，下方是一排细线图标操作。",
      notes: ["助手回复没有头像和气泡，标题与列表直接使用正文样式。", "代码块使用深色圆角容器，内部横向滚动。", "输入器展开后第二行是加号与麦克风；云端对话不提供模型选择，模型在任务会话里切换。"],
      components: ["用户气泡", "助手正文", "消息操作", "代码块", "输入器"],
      states: [["填入示例问题", "suggestion"], ["发送示例消息", "send-chat"], ["新建对话", "new-chat"]]
    },
    {
      id: "chats", no: "05", name: "对话历史", group: "任务与对话", category: "work", route: "/chats",
      desc: "与 ChatGPT 侧栏一致的列表：标题为主、时间为辅，行间用细分隔线，不使用卡片和图标方块。",
      notes: ["会话标题与最后一句预览优先，时间退居右侧。", "左滑删除跟手，释放后使用弹簧吸附。", "空状态直接引导开始新对话。"],
      components: ["顶部栏", "列表行", "滑动删除", "空状态"],
      states: [["打开对话操作列表", "chat-actions"], ["删除确认弹窗", "open-dialog", 'data-dialog="delete-chat"'], ["返回对话", "back-chat"]]
    },
    {
      id: "tasks", no: "06", name: "任务", group: "任务与对话", category: "work", route: "/(tabs)/tasks",
      desc: "任务页展示这台电脑上的全部项目与会话列表。点项目筛选会话，点会话进入对话并给电脑发指令。",
      notes: ["项目行显示名称、路径和会话数量，选中后用勾选标记。", "会话行显示状态圆点、标题、项目、分支与时间。", "右上角「+」新建会话；待审批始终排在最前。"],
      components: ["顶部栏", "项目列表", "会话列表", "胶囊筛选", "状态圆点", "进度条"],
      states: [["新建会话", "new-task"], ["筛选项目", "select-project"], ["打开会话", "open-session"], ["打开审批", "open-approval"]]
    },
    {
      id: "task-detail", no: "07", name: "会话详情", group: "任务与对话", category: "work", route: "/task/[id]",
      desc: "在会话里给电脑发指令：顶部显示项目、分支、进度和模型，底部发送指令后桌面端立即执行。",
      notes: ["模型选择只在这里出现，切换后对下一条指令生效。", "指令以用户气泡显示，随后是桌面端的执行事件。", "停止任务是红色文字按钮，需要二次确认。"],
      components: ["顶部栏", "会话摘要", "模型选择", "时间线", "代码块", "指令输入器"],
      states: [["选择模型", "model-picker"], ["发送指令", "follow-up"], ["更多操作列表", "task-actions"], ["停止任务确认", "open-dialog", 'data-dialog="stop-task"'], ["查看待审批", "open-approval"]]
    },
    {
      id: "approval", no: "08", name: "审批确认", group: "任务与对话", category: "work", route: "tasks · approval sheet",
      desc: "底部抽屉保留任务上下文：命令放在深色代码块中，「拒绝」为灰底，「允许执行」为黑底。",
      notes: ["决策依据（命令、路径、Diff）完整可见后才出现按钮。", "主次按钮权重分明，但都不使用彩色。", "决策后显示结果并更新列表。"],
      components: ["底部抽屉", "代码块", "列表行", "主按钮", "次按钮"],
      states: [["允许命令", "approve"], ["拒绝命令", "reject"]]
    },
    {
      id: "workspace", no: "09", name: "新建任务", group: "任务与对话", category: "work", route: "tasks · composer sheet",
      desc: "抽屉内用列表选择工作区，用胶囊切换执行方式，描述使用多行输入，主按钮为黑色。",
      notes: ["选中项用勾选图标标记，不改变整行底色。", "本地目录与工作树隔离的差异用一句白话解释。", "键盘弹起时抽屉内容可滚动。"],
      components: ["底部抽屉", "单选列表", "胶囊切换", "多行输入", "主按钮"],
      states: [["切换工作区", "select-workspace"], ["放弃草稿确认", "open-dialog", 'data-dialog="discard-task"'], ["派发任务", "dispatch"]]
    },
    {
      id: "terminals", no: "10", name: "终端列表", group: "终端与设置", category: "system", route: "/(tabs)/terminals",
      desc: "桌面端已打开的终端以列表行呈现，Shell、尺寸与 PID 作为次要信息。",
      notes: ["目录名是主信息，其余信息退到第二行。", "桌面端离线或能力不支持时展示对应原因。", "未连接设备时引导先完成配对。"],
      components: ["顶部栏", "列表行", "状态圆点", "空状态"],
      states: [["打开终端镜像", "open-terminal"]]
    },
    {
      id: "terminal", no: "11", name: "终端镜像", group: "终端与设置", category: "system", route: "/terminal/[id]",
      desc: "终端输出使用与 ChatGPT 代码块相同的深色表面；默认只读，申请输入权后才能写入。",
      notes: ["Esc、Tab、Ctrl-C、Enter 做成高频键位。", "深色只属于终端输出，不影响页面其余部分。", "输入权被占用时显示持有者，并允许重新申请。"],
      components: ["终端输出", "租约状态", "快捷键", "命令输入", "说明文字"],
      states: [["申请 / 释放输入权", "toggle-lease"], ["发送 Ctrl-C", "ctrl-c"]]
    },
    {
      id: "profile", no: "12", name: "我的", group: "终端与设置", category: "system", route: "/(tabs)/settings",
      desc: "设置页采用 ChatGPT 的分组列表：账号行、用量、分组设置行、开关与危险操作。",
      notes: ["没有卡片边框，分组之间用留白和标题区分。", "在线通知与离线推送分别解释权限和依赖。", "自建网关入口默认隐藏，连续点击版本号解锁。"],
      components: ["账号行", "用量统计", "设置行", "开关", "胶囊切换", "危险操作"],
      states: [["退出登录确认", "open-dialog", 'data-dialog="logout"'], ["清空数据确认", "open-dialog", 'data-dialog="clear-cloud"'], ["设备操作列表", "device-actions"], ["切换外观", "appearance"], ["开关通知", "toggle-push"]]
    },
    {
      id: "memories", no: "13", name: "记忆管理", group: "终端与设置", category: "system", route: "/memories",
      desc: "自动记忆开关与条目列表。条目是普通列表行，删除操作在行尾。",
      notes: ["开关关闭后同时停止注入与提炼，文案明确说明。", "单条删除与全部清空均需要确认。", "记忆内容使用完整句子。"],
      components: ["顶部栏", "开关", "列表行", "删除操作", "空状态"],
      states: [["切换自动记忆", "toggle-memory"], ["删除一条记忆", "open-dialog", 'data-dialog="delete-memory"'], ["清空全部记忆", "open-dialog", 'data-dialog="clear-memories"']]
    }
  ];

  const byId = Object.fromEntries(screens.map((screen) => [screen.id, screen]));

  const state = {
    loginStep: "email",
    loginMethod: "email",
    chatStarted: false,
    chatDraft: "",
    chatPrompt: "",
    chatTitle: "",
    chatStreaming: false,
    historyQuery: "",
    model: "DeepSeek V4.1 Flash",
    deviceExpanded: false,
    taskFilter: "all",
    taskProject: "all",
    activeSession: 0,
    sessionLog: [],
    projects: [
      ["my-agent-platform", "~/XORE/my-agent-platform"],
      ["ocira-web", "~/XORE/ocira-web"],
      ["docs-site", "~/XORE/docs-site"],
      ["design-kit", "~/XORE/design-kit"]
    ],
    sessions: [
      { title: "完成移动端推送通知联调", project: "my-agent-platform", branch: "feat/mobile-push", model: "Auto", status: "执行中", dot: "green", running: true, progress: 68, time: "2 分钟前" },
      { title: "修复远端 SSE 分片解码", project: "my-agent-platform", branch: "fix/mobile-sse", model: "Claude", status: "等待审批", dot: "amber", running: false, time: "18 分钟前" },
      { title: "为 remote-sync 补充快照测试", project: "my-agent-platform", branch: "test/remote-sync", model: "Auto", status: "已完成", dot: "gray", running: false, time: "1 小时前" },
      { title: "整理设置页中英文文案", project: "ocira-web", branch: "feat/i18n", model: "GPT", status: "已结束", dot: "gray", running: false, time: "昨天" }
    ],
    overlay: null,
    returnScreen: "home",
    approvalDecided: null,
    workspace: "my-agent-platform",
    isolation: "local",
    terminalLease: false,
    terminalLines: [
      { type: "muted", text: "Last login: Wed Dec 10 14:32:08 on ttys001" },
      { type: "prompt", text: "~/XORE/my-agent-platform", command: "pnpm --filter @myagent/mobile typecheck" },
      { text: "> tsc --noEmit" },
      { type: "green", text: "✓ 42 files checked · no type errors" },
      { type: "muted", text: "─ waiting for next command ─" }
    ],
    terminalDraft: "",
    memoryEnabled: true,
    memories: [
      ["偏好用中文沟通，代码注释保持简洁。", "今天 14:18"],
      ["移动端图标统一使用 lucide，不使用 emoji。", "12 月 8 日"],
      ["审批、推送和任务完成优先在 iPhone 上提醒。", "12 月 6 日"]
    ],
    pushEnabled: true,
    appearance: "system",
    prompt: "",
    devicePaired: true,
    dialog: null,
    actionTarget: null,
    conversations: [
      ["整理本周产品演示脚本", "已经按登录、首页、审批和终端四段整理…", "14:06"],
      ["解释 E2EE v2 握手流程", "转录绑定用于防止中继替换公钥…", "昨天"],
      ["移动端推送链路检查", "最后分别测试前台、后台和锁屏状态。", "昨天"],
      ["README 中英双语", "英文版已放在 docs/en/README.md。", "12 月 8 日"],
      ["任务列表分页方案", "建议使用快照 + 行增量，而不是每次全量拉取。", "12 月 6 日"]
    ]
  };

  /* Destructive confirmations: title, plain-language consequence, destructive button label, follow-up action. */
  const DIALOGS = {
    "delete-chat": { title: "删除对话？", message: "此对话及其消息将被永久删除，无法恢复。", confirm: "删除", action: "do-delete-chat" },
    "clear-cloud": { title: "清空云端对话数据？", message: "将永久删除全部会话、消息与记忆，此操作无法撤销。", confirm: "清空", action: "do-clear-cloud" },
    "logout": { title: "退出登录？", message: "退出后需要重新验证邮箱才能登录。已配对的桌面端不受影响。", confirm: "退出登录", action: "do-logout" },
    "remove-device": { title: "移除这台设备？", message: "本机保存的设备凭证会立即删除，之后需要重新扫码配对。", confirm: "移除", action: "do-remove-device" },
    "delete-memory": { title: "删除这条记忆？", message: "模型不会再在新对话中使用它。", confirm: "删除", action: "do-delete-memory" },
    "clear-memories": { title: "清空全部记忆？", message: "所有长期偏好都会被删除，此操作无法撤销。", confirm: "全部清空", action: "do-clear-memories" },
    "stop-task": { title: "停止任务？", message: "任务会立即中断，已完成的改动保留在当前工作区。", confirm: "停止任务", action: "do-stop-task" },
    "discard-task": { title: "放弃这条任务？", message: "已输入的指令不会保存。", confirm: "放弃", action: "do-discard-task" }
  };

  /* ------------------------------------------------------------------ */
  /* Shared mobile building blocks                                      */
  /* ------------------------------------------------------------------ */

  const statusBar = () => `
    <div class="statusbar">
      <span class="status-time">9:41</span>
      <div class="status-icons" aria-hidden="true">
        <svg viewBox="0 0 18 12"><rect x="0" y="8" width="3" height="4" rx="1"/><rect x="5" y="5.5" width="3" height="6.5" rx="1"/><rect x="10" y="3" width="3" height="9" rx="1"/><rect x="15" y="0" width="3" height="12" rx="1"/></svg>
        <svg viewBox="0 0 18 14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M2 5a11 11 0 0 1 14 0M5 8.5a6.5 6.5 0 0 1 8 0"/><circle cx="9" cy="12" r="1" fill="currentColor" stroke="none"/></svg>
        <span class="battery"><i></i></span>
      </div>
    </div><div class="dynamic-island" aria-hidden="true"></div>`;

  const homeIndicator = () => `<div class="home-indicator" aria-hidden="true"></div>`;

  const circleBtn = (iconName, action, label, attrs = "", cls = "") =>
    `<button class="circle-btn ${cls}" type="button" data-action="${action}" aria-label="${label}" ${attrs}>${icon(iconName)}</button>`;

  const pillGroup = (buttons) => `<div class="pill-group">${buttons.join('<span class="pill-divider"></span>')}</div>`;

  const topBar = ({ left = "", title = "", right = "", back = false, cls = "" }) => `
    <header class="topbar ${cls}">
      <div class="topbar-side left">${back ? circleBtn("chevron-left", "back", "返回") : left}</div>
      ${title ? `<div class="topbar-title">${title}</div>` : ""}
      <div class="topbar-side right">${right}</div>
    </header>`;

  const tabBar = (active, badges = false) => {
    const tabs = [
      ["chat", "home", "首页", "home"],
      ["tasks", "tasks", "任务", "tasks"],
      ["terminals", "terminal", "终端", "terminals"],
      ["profile", "user", "我的", "profile"]
    ];
    return `<nav class="tabbar" aria-label="主导航">${tabs.map(([key, iconName, label, target]) => `
      <button class="tab-item ${active === key ? "active" : ""}" type="button" data-action="tab" data-target="${target}" aria-label="${label}" ${active === key ? 'aria-current="page"' : ""}>
        <span class="tab-icon">${icon(iconName)}</span>
        ${badges && key === "tasks" ? `<span class="tab-badge">1</span>` : ""}
      </button>`).join("")}</nav>`;
  };

  const pill = (text, tone = "", dot = false) =>
    `<span class="pill ${tone}">${dot ? `<i class="status-dot ${tone}"></i>` : ""}${text}</span>`;

  const button = (label, action, opts = {}) => {
    const { variant = "secondary", size = "", iconName = "", disabled = false, data = "", cls = "" } = opts;
    return `<button type="button" class="btn ${variant} ${size} ${cls}" data-action="${action}" ${data} ${disabled ? "disabled" : ""}>
      ${iconName ? icon(iconName) : ""}<span>${label}</span>${opts.trailing ? icon(opts.trailing) : ""}
    </button>`;
  };

  const row = ({ icon: iconName = "", title, sub = "", time = "", chevron = false, action = "", data = "", cls = "", strong = false, tag = "button" }) => `
    <${tag} class="row ${cls} ${strong ? "is-strong" : ""}" ${tag === "button" ? 'type="button"' : ""} ${action ? `data-action="${action}"` : ""} ${data}>
      ${iconName ? icon(iconName, "lead") : ""}
      <span class="row-main"><span class="row-title">${title}</span>${sub ? `<span class="row-sub">${sub}</span>` : ""}</span>
      ${time ? `<span class="row-time">${time}</span>` : ""}
      ${chevron ? icon("chevron-right", "row-chevron") : ""}
    </${tag}>`;

  const hostRow = (online = true, action = "toggle-device") => row({
    icon: "laptop",
    title: "文鑫的 MacBook Pro",
    sub: online ? "在线 · 端到端加密 v2" : "桌面端离线 · 显示上次同步内容",
    chevron: true,
    action,
    data: action === "toggle-device" ? `aria-expanded="${state.deviceExpanded}"` : "",
    cls: "device-row"
  });

  const sessionRow = (s, index) => `<button class="row task-row" type="button" data-action="open-session" data-index="${index}">
    <i class="status-dot ${s.dot}"></i>
    <span class="row-main">
      <span class="row-title">${s.title}</span>
      <span class="row-sub">${s.status} · ${s.project} · ${s.branch}</span>
      ${s.running ? `<span class="progress"><i style="width:${s.progress}%"></i></span>` : ""}
    </span>
    <span class="row-time">${s.time}</span>
  </button>`;

  const approvalRow = () => row({
    icon: "shield",
    title: "1 项命令等待审批",
    sub: "pnpm typecheck · 需要你确认",
    chevron: true,
    action: "open-approval",
    cls: "approval-row"
  });

  /* Composer never exposes model selection: that lives in the task session header. */
  const composer = ({ value = "", placeholder = "问点什么", streaming = false, home = false, fieldId = "chat-input" } = {}) => {
    const hasText = Boolean(value.trim());
    return `<div class="composer ${home ? "composer-home" : ""} ${hasText ? "has-draft" : ""}">
      <div class="composer-pill">
        <button class="composer-plus" type="button" data-action="toggle-tools" aria-label="添加内容或选择工具">${icon("plus")}</button>
        <div class="composer-input">
          <textarea id="${fieldId}" rows="1" placeholder="${placeholder}" aria-label="消息输入">${esc(value)}</textarea>
        </div>
        <button class="composer-mic" type="button" data-action="toast" data-message="语音输入优先使用本机 Whisper" aria-label="语音输入">${icon("mic")}</button>
      </div>
      <button class="composer-send is-stop" type="button" data-action="stop-chat" aria-label="停止生成" ${streaming ? "" : "hidden"}>${icon("x")}</button>
      <button class="composer-send" type="button" data-action="send-chat" aria-label="发送" ${!streaming && hasText ? "" : "hidden"}>${icon("arrow-up")}</button>
      <button class="composer-send is-voice" type="button" data-action="toast" data-message="语音输入优先使用本机 Whisper" aria-label="语音输入" ${!streaming && !hasText ? "" : "hidden"}>${icon("wave")}</button>
    </div>${home ? `<p class="composer-note">ocira 可能会出错，重要操作请先确认。</p>` : ""}`;
  };

  const scroll = (content, extra = "") => `<div class="scroll-area ${extra}">${content}</div>`;

  let frameSequence = 0;
  const FIELD_IDS = "login-email|login-phone|login-code|chat-input|task-prompt|follow-up-input|terminal-command|history-search|component-chat-input|dlg-title|dlg-desc";
  const screenFrame = (id, interactive = true) => {
    const uid = ++frameSequence;
    const content = `${renderScreen(id)}${overlayMarkup(id)}${dialogMarkup(id)}`
      .replace(new RegExp(`\\bid="(${FIELD_IDS})"`, "g"), `id="$1-${uid}"`)
      .replace(new RegExp(`\\bfor="(${FIELD_IDS})"`, "g"), `for="$1-${uid}"`);
    const appearanceClass = state.appearance === "light" ? "force-light" : state.appearance === "dark" ? "force-dark" : "";
    return `<div class="device-frame" data-device="${id}" ${interactive ? "" : "inert"}>
      <div class="device"><section class="screen screen-${id} ${appearanceClass}" aria-label="${byId[id].name}页面">
        ${statusBar()}<div class="screen-body">${content}</div>${homeIndicator()}
      </section></div>
    </div>`;
  };

  /* ------------------------------------------------------------------ */
  /* Screens                                                            */
  /* ------------------------------------------------------------------ */

  function renderLogin() {
    const codeStep = state.loginStep === "code";
    const byPhone = state.loginMethod === "phone";
    const target = byPhone ? "+86 138 0000 8000" : "wenxin@ocira.dev";
    const methods = [
      ["google", "使用 Google 账户继续", "原型不连接 Google 登录"],
      ["apple", "使用 Apple 账户继续", "原型不连接 Apple 登录"],
      ["microsoft", "使用 Microsoft 账户继续", "原型不连接 Microsoft 登录"],
      ["github", "使用 GitHub 账户继续", "原型不连接 GitHub 登录"],
      ["smartphone", "使用电话号码继续", null]
    ];
    return `<div class="login-bg" aria-hidden="true"><i class="blob blob-one"></i><i class="blob blob-two"></i><i class="blob blob-three"></i></div>
    ${scroll(`
      <section class="glass-card">
        <div class="auth-head">
          ${imgMark("auth-logo")}
          <h1>${codeStep ? "输入验证码" : "登录 ocira"}</h1>
          <p>${codeStep ? `验证码已发送至 ${target}` : "一个账号通 Web、桌面端与手机端"}</p>
        </div>
        <div class="auth-step">
          ${codeStep ? `
            <div class="field"><label for="login-code">验证码</label><input class="input code-input" id="login-code" inputmode="numeric" maxlength="6" value="246810" aria-label="6 位验证码" /></div>
            ${button("登录", "submit-code", { variant: "primary" })}
            <div class="auth-links">
              ${button("重新发送 58s", "toast", { variant: "ghost", size: "small", disabled: true, data: 'data-message="验证码已重新发送（演示）"' })}
              ${button(byPhone ? "更换手机号" : "更换邮箱", "change-email", { variant: "ghost", size: "small" })}
            </div>
          ` : `
            <div class="field">
              <label for="${byPhone ? "login-phone" : "login-email"}">${byPhone ? "手机号码" : "邮箱地址"}</label>
              <div class="field-icon">${icon(byPhone ? "smartphone" : "mail")}<input class="input with-icon" id="${byPhone ? "login-phone" : "login-email"}" type="${byPhone ? "tel" : "email"}" value="${byPhone ? "138 0000 8000" : "wenxin@ocira.dev"}" placeholder="${byPhone ? "138 0000 8000" : "you@example.com"}" /></div>
            </div>
            ${button("继续", "send-code", { variant: "primary" })}
            <div class="auth-divider"><span>或</span></div>
            <div class="method-list">
              ${methods.filter(([iconName]) => !(byPhone && iconName === "smartphone")).map(([iconName, label, message]) => `
                <button class="method-btn" type="button" data-action="${message ? "toast" : "login-phone"}" ${message ? `data-message="${message}"` : ""}>${icon(iconName)}<span>${label}</span></button>`).join("")}
              ${byPhone ? `<button class="method-btn" type="button" data-action="login-email">${icon("mail")}<span>使用邮箱继续</span></button>` : ""}
            </div>
          `}
        </div>
        <p class="auth-foot">继续即表示同意《服务条款》与《隐私政策》</p>
      </section>
      <button class="auth-server" type="button" data-action="toast" data-message="服务器设置：正式包使用默认云网关">${icon("globe")}服务器：cloud.ocira.dev</button>
    `, "auth-scroll")}`;
  }

  function renderPair() {
    return `${topBar({ title: "配对桌面端", back: true })}
      ${scroll(`
        <div class="scan-visual"><div class="scan-frame"><i></i><i></i><i></i><i></i><span class="scan-line"></span></div></div>
        <p class="scan-caption">将桌面端二维码放进取景框</p>
        ${button("打开相机扫码", "simulate-pair", { variant: "primary", iconName: "camera" })}
        <div class="section-label">或粘贴配对链接</div>
        <div class="field"><input class="input" value="ocira://pair?code=8F2K…#pk=…" aria-label="配对链接" /></div>
        ${button("从剪贴板粘贴并配对", "toast", { variant: "secondary", iconName: "paperclip", data: 'data-message="已读取演示剪贴板内容"' })}
        <p class="note">${icon("lock")}配对码 5 分钟内有效。私钥仅保存在这台手机，云中继只转发密文。移除配对后，本机保存的设备凭证会立即删除。</p>
      `)}`;
  }

  function renderHome() {
    return `${topBar({
      left: circleBtn("sidebar", "open-history", "打开对话历史"),
      right: pillGroup([
        circleBtn("edit", "new-chat", "新建对话"),
        circleBtn("more", "toast", "更多", 'data-message="更多：设置与帮助"')
      ])
    })}
    ${scroll(`
      <div class="greeting"><strong>下午好，文鑫</strong><span>今天想一起完成什么？</span></div>
      <div class="hairline"></div>
      ${approvalRow()}
      ${hostRow(true)}
      ${state.deviceExpanded ? `
        <div class="device-panel">
          <div class="device-panel-head"><span>正在进行 · 移动端推送联调</span><span>68%</span></div>
          <span class="progress"><i style="width:68%"></i></span>
          <div class="device-panel-actions">
            <button type="button" data-action="open-task">查看任务</button>
            <button type="button" data-action="new-task">派发远程任务</button>
            <button type="button" data-action="tab" data-target="terminals">打开终端</button>
          </div>
        </div>` : ""}
      ${[
        ["message", "把本周更新整理成 5 分钟演示"],
        ["tasks", "看看 MacBook 上正在进行什么"],
        ["brain", "用简单的话说明 E2EE v2"],
        ["edit", "起草一份中英双语 README"]
      ].map(([iconName, prompt]) => `
        <button class="row suggestion-row" type="button" data-action="home-prompt" data-prompt="${prompt}">
          ${icon(iconName, "lead")}<span class="row-main"><span class="row-title">${prompt}</span></span>
        </button>`).join("")}
      <div class="section-label">最近对话</div>
      ${[
        ["整理本周产品演示脚本", "14:06"],
        ["解释 E2EE v2 握手流程", "昨天"],
        ["移动端推送链路检查", "昨天"]
      ].map(([title, time]) => row({ title, time, action: "open-chat" })).join("")}
    `, "home-scroll")}
    ${composer({ home: true, value: state.chatDraft })}
    ${tabBar("chat", true)}`;
  }

  function renderChat() {
    const messageActions = `
      <div class="msg-actions" aria-label="助手消息操作">
        <button type="button" data-action="toast" data-message="已复制回答" aria-label="复制">${icon("copy")}</button>
        <button type="button" data-action="toast" data-message="开始朗读回答（演示）" aria-label="朗读">${icon("volume")}</button>
        <button type="button" data-action="toast" data-message="已记录赞同" aria-label="赞同">${icon("thumbs-up")}</button>
        <button type="button" data-action="toast" data-message="已记录反馈" aria-label="反对">${icon("thumbs-down")}</button>
        <button type="button" data-action="toast" data-message="正在重新生成（演示）" aria-label="重新生成">${icon("refresh")}</button>
        <button type="button" data-action="toast" data-message="分享回答（演示）" aria-label="分享">${icon("share")}</button>
      </div>`;
    const empty = `
      <div class="chat-empty">
        <h2>有什么可以帮你？</h2>
        ${["解释这段代码的作用", "给这个函数写单元测试", "把 README 改成中英双语"].map((text, index) => `
          <button class="row suggestion-row" type="button" data-action="suggestion" data-index="${index}">
            ${icon("sparkles", "lead")}<span class="row-main"><span class="row-title">${text}</span></span>
          </button>`).join("")}
      </div>`;
    const userPrompt = state.chatPrompt || "帮我检查移动端推送链路，列出需要验证的环节。";
    const thread = `
      <div class="chat-thread">
        <div class="msg-user">${esc(userPrompt)}</div>
        <article class="msg-assistant">
          ${state.chatStreaming ? `<div class="typing-dots"><i></i><i></i><i></i></div>` : `
            <p>可以按「在线通知」和「离线推送」两条链路验证：</p>
            <h4>1. 在线通知</h4>
            <p>App 在后台但仍连接桌面端时，由本机直接提示待审批和任务结束。</p>
            <div class="code-block"><span class="cm">// 确认权限与当前配对设备</span>
<span class="kw">await</span> notifications.registerPush(token);</div>
            <h4>2. 离线推送</h4>
            <p>需要 APNs 凭证与 EAS 真机包；桌面端只在配对手机离线时发送。</p>
            <p>最后分别测试前台、后台、锁屏和桌面端离线四种状态。</p>
            ${messageActions}`}
        </article>
      </div>`;
    return `${topBar({
      left: circleBtn("sidebar", "open-history", "打开对话历史"),
      right: pillGroup([
        circleBtn("edit", "new-chat", "新建对话"),
        circleBtn("more", "toast", "更多", 'data-message="更多：分享、导出、删除"')
      ])
    })}
    ${scroll(state.chatStarted ? thread : empty)}
    ${composer({ value: state.chatDraft, streaming: state.chatStreaming })}`;
  }

  function renderChats() {
    return `${topBar({ title: "对话历史", back: true, right: circleBtn("edit", "new-chat", "新建对话") })}
      ${scroll(`
        <div class="list">
          ${state.conversations.length ? state.conversations.map(([title, preview, time], index) => `
            <div class="row chat-row">
              <button class="row-main row-tap" type="button" data-action="open-chat"><span class="row-title">${title}</span><span class="row-sub">${preview}</span></button>
              <span class="row-time">${time}</span>
              <button class="row-action" type="button" data-action="chat-actions" data-index="${index}" aria-label="对话操作">${icon("more")}</button>
            </div>`).join("") : `
            <div class="empty"><h3>还没有对话</h3><p>开始一次新的云端对话，历史会出现在这里。</p>${button("新建对话", "new-chat", { variant: "secondary", size: "small" })}</div>`}
        </div>
        <p class="note center">点按「…」可分享、重命名或删除对话</p>
      `)}`;
  }

  function renderTasks() {
    const filters = [["all", "全部"], ["running", "进行中"], ["done", "已结束"]];
    const visible = state.sessions
      .map((s, index) => ({ s, index }))
      .filter(({ s }) => state.taskProject === "all" || s.project === state.taskProject)
      .filter(({ s }) => state.taskFilter === "all" || (state.taskFilter === "running" ? s.running || s.dot === "amber" : !s.running && s.dot !== "amber"));
    return `${topBar({
      left: circleBtn("sidebar", "open-history", "打开对话历史"),
      title: "任务",
      right: pillGroup([
        circleBtn("plus", "new-task", "新建会话"),
        circleBtn("more", "toast", "更多", 'data-message="更多：刷新、切换设备"')
      ])
    })}
    ${scroll(`
      ${hostRow(true, "toast")}
      ${approvalRow()}
      <div class="section-label">电脑项目</div>
      <div class="list">
        ${state.projects.map(([name, path]) => {
          const count = state.sessions.filter((s) => s.project === name).length;
          const selected = state.taskProject === name;
          return `<button class="row option-row ${selected ? "selected" : ""}" type="button" data-action="select-project" data-value="${name}">
            ${icon("folder", "lead")}<span class="row-main"><span class="row-title">${name}</span><span class="row-sub">${path} · ${count} 个会话</span></span>
            ${selected ? icon("check", "row-check") : icon("chevron-right", "row-chevron")}
          </button>`;
        }).join("")}
      </div>
      <div class="section-label-row">
        <span class="section-label">会话${state.taskProject === "all" ? "" : ` · ${state.taskProject}`}</span>
        ${state.taskProject === "all" ? "" : `<button class="text-action" type="button" data-action="select-project" data-value="all">显示全部项目</button>`}
      </div>
      <div class="chips" role="group" aria-label="筛选会话">
        ${filters.map(([value, label]) => `<button class="chip ${state.taskFilter === value ? "active" : ""}" type="button" data-action="filter" data-value="${value}">${label}</button>`).join("")}
      </div>
      <div class="list">
        ${visible.length ? visible.map(({ s, index }) => sessionRow(s, index)).join("") : `<div class="empty"><h3>这个项目还没有会话</h3><p>新建一个会话，给电脑发第一条指令。</p>${button("新建会话", "new-task", { variant: "secondary", size: "small" })}</div>`}
      </div>
    `)}
    ${tabBar("tasks", true)}`;
  }

  function renderTaskDetail() {
    const s = state.sessions[state.activeSession] || state.sessions[0];
    return `${topBar({ title: s.title, back: true, right: circleBtn("more", "task-actions", "更多操作") })}
      ${scroll(`
        <div class="detail-meta"><i class="status-dot ${s.dot}"></i>${s.status} · ${s.project} · ${s.branch}</div>
        <div class="session-tools">
          <button class="session-model" type="button" data-action="model-picker" aria-label="选择模型">${icon("sparkles")}<span>${s.model}</span>${icon("chevron-down")}</button>
          ${s.running ? `<span class="session-progress">${s.progress}%</span>` : ""}
        </div>
        ${s.running ? `<span class="progress"><i style="width:${s.progress}%"></i></span>` : ""}
        <div class="section-label">执行进展</div>
        <div class="timeline">
          ${state.sessionLog.map((entry) => entry.type === "user"
            ? `<div class="msg-user session-msg">${esc(entry.text)}</div>`
            : `<div class="row timeline-row"><i class="status-dot ${entry.dot || "gray"}"></i><span class="row-main"><span class="row-title">${entry.title}</span><span class="row-sub">${entry.sub}</span></span><span class="row-time">${entry.time}</span></div>`).join("")}
          ${[
            ["green", "类型检查通过", "mobile · 42 files · no errors", "14:31"],
            ["amber", "等待命令审批", "pnpm --filter @myagent/mobile test", "14:28"],
            ["gray", "修改推送注册逻辑", "src/state/remote.tsx · +38 −12", "14:24"],
            ["gray", "会话已创建", `使用 ${s.model} 模型，在 ${s.branch} 中执行`, "14:18"]
          ].map(([dot, title, sub, time]) => `
            <button class="row timeline-row" type="button" ${dot === "amber" ? 'data-action="open-approval"' : ""}>
              <i class="status-dot ${dot}"></i>
              <span class="row-main"><span class="row-title">${title}</span><span class="row-sub">${sub}</span></span>
              <span class="row-time">${time}</span>
            </button>`).join("")}
        </div>
        <div class="section-label">文件变更</div>
        <div class="code-block diff"><span class="cm">src/lib/push.ts</span>
<span class="add">+ await Notifications.registerDeviceAsync();</span>
<span class="del">- const token = await getExpoPushToken();</span></div>
        ${button("停止任务", "open-dialog", { variant: "danger", iconName: "stop", data: 'data-dialog="stop-task"' })}
      `)}
      <div class="composer followup">
        <div class="composer-pill">
          <button class="composer-plus" type="button" data-action="toggle-tools" aria-label="添加内容或选择工具">${icon("plus")}</button>
          <div class="composer-input"><textarea id="follow-up-input" rows="1" placeholder="给电脑发指令…" aria-label="给电脑发指令"></textarea></div>
          <button class="composer-mic" type="button" data-action="toast" data-message="语音输入优先使用本机 Whisper" aria-label="语音输入">${icon("mic")}</button>
        </div>
        <button class="composer-send" type="button" data-action="follow-up" aria-label="发送指令">${icon("arrow-up")}</button>
      </div>`;
  }

  function renderTerminals() {
    return `${topBar({
      left: circleBtn("sidebar", "open-history", "打开对话历史"),
      title: "终端",
      right: circleBtn("refresh", "toast", "刷新", 'data-message="终端列表已刷新"')
    })}
    ${scroll(`
      ${hostRow(true, "toast")}
      <div class="section-label">桌面端终端</div>
      <div class="list">
        ${[
          ["my-agent-platform", "zsh · 120×32 · pid 4821", "green"],
          ["apps/mobile", "zsh · 100×28 · pid 5108", "gray"]
        ].map(([cwd, meta, dot]) => `
          <button class="row" type="button" data-action="open-terminal">
            <i class="status-dot ${dot}"></i>
            <span class="row-main"><span class="row-title">${cwd}</span><span class="row-sub">${meta}</span></span>
            ${icon("chevron-right", "row-chevron")}
          </button>`).join("")}
      </div>
      <div class="section-label">后台任务</div>
      <div class="list">
        <div class="row"><i class="status-dot green"></i><span class="row-main"><span class="row-title">Expo Metro</span><span class="row-sub">job-219 · 运行 18 分钟</span></span><span class="row-time">运行中</span></div>
      </div>
      <p class="note">${icon("lock")}未挂载的终端不会向手机投递输出。镜像默认只读；申请输入权后才能发送命令。</p>
    `)}
    ${tabBar("terminals")}`;
  }

  function renderTerminal() {
    const canWrite = state.terminalLease;
    return `${topBar({ title: "my-agent-platform", back: true, right: circleBtn("refresh", "toast", "重新挂载", 'data-message="已重新挂载终端输出"') })}
      ${scroll(`
        <div class="lease-row">
          <i class="status-dot green"></i>
          <span class="lease-text">${canWrite ? "持有输入权" : "只读"}</span>
          <button class="btn secondary small" type="button" data-action="toggle-lease">${canWrite ? "释放" : "申请输入权"}</button>
        </div>
        <div class="terminal-block">
          <div class="terminal-output">${state.terminalLines.map((line) => {
            const cls = line.type === "prompt" || line.type === "green" ? "ok" : line.type === "muted" ? "cm" : "";
            return `<div class="${cls}">${line.type === "prompt" ? `➜ ${line.text} $ ${line.command || ""}` : line.text}</div>`;
          }).join("")}<span class="term-cursor"></span></div>
        </div>
        <div class="quick-keys">
          ${["Esc", "Tab", "Ctrl-C", "Enter"].map((key) => `<button class="keycap" type="button" data-action="key" data-key="${key}" ${canWrite ? "" : "disabled"}>${key}</button>`).join("")}
        </div>
        <div class="composer followup">
          <div class="composer-pill">
            <div class="composer-input"><input class="input bare mono" id="terminal-command" value="${esc(state.terminalDraft || "")}" placeholder="${canWrite ? "输入 shell 命令" : "先申请输入权"}" ${canWrite ? "" : "disabled"} aria-label="终端命令" /></div>
          </div>
          <button class="composer-send" type="button" data-action="send-terminal" ${canWrite ? "" : "disabled"} aria-label="发送命令">${icon("arrow-up")}</button>
        </div>
        <p class="note">${canWrite ? "输入权仅属于当前设备；离开页面后会自动释放。" : "输入权当前未被占用。申请后，桌面端与其他手机将暂时无法写入。"}</p>
      `)}`;
  }

  function renderProfile() {
    return `${topBar({ left: circleBtn("sidebar", "open-history", "打开对话历史"), title: "我的" })}
    ${scroll(`
      <div class="account-row">
        <span class="avatar">W</span>
        <span class="row-main"><span class="row-title is-strong">文鑫</span><span class="row-sub">wenxin@ocira.dev</span></span>
        ${pill("Pro")}
      </div>
      <div class="usage">
        <div><strong>2,480</strong><span>剩余算力点</span></div>
        <div><strong>128</strong><span>近 30 天请求</span></div>
        <div><strong>360</strong><span>30 天消耗</span></div>
      </div>
      <div class="section-label">对话与设备</div>
      <div class="list">
        ${row({ icon: "brain", title: "记忆管理", sub: `${state.memories.length} 条长期偏好 · 自动记忆已开启`, chevron: true, action: "open-memories" })}
        <div class="row"><span class="row-main"><span class="row-title">推送通知</span><span class="row-sub">${state.pushEnabled ? "在线通知已开启 · 离线推送未配置" : "通知已关闭"}</span></span><button class="switch ${state.pushEnabled ? "on" : ""}" type="button" data-action="toggle-push" role="switch" aria-checked="${state.pushEnabled}" aria-label="在线通知"></button></div>
        ${state.devicePaired
          ? row({ icon: "laptop", title: "已配对设备", sub: "MacBook Pro · 端到端加密 v2", chevron: true, action: "device-actions" })
          : row({ icon: "laptop", title: "未配对设备", sub: "扫码连接桌面端后即可远程操作", chevron: true, action: "tab", data: 'data-target="pair"' })}
      </div>
      <div class="section-label">外观</div>
      <div class="chips">
        ${[["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]].map(([value, label]) => `<button class="chip ${state.appearance === value ? "active" : ""}" type="button" data-action="appearance" data-value="${value}">${label}</button>`).join("")}
      </div>
      <div class="section-label">数据与账号</div>
      <div class="list">
        ${row({ icon: "trash", title: "清空云端对话数据", sub: "删除全部会话、消息与记忆，不可恢复", chevron: true, action: "open-dialog", data: 'data-dialog="clear-cloud"', cls: "danger" })}
        ${row({ icon: "logout", title: "退出登录", chevron: true, action: "open-dialog", data: 'data-dialog="logout"', cls: "danger" })}
      </div>
      <p class="note center">ocira mobile 0.1.0 · 连续点击版本号 7 次打开网关设置</p>
    `)}
    ${tabBar("profile")}`;
  }

  function renderMemories() {
    return `${topBar({ title: "记忆", back: true, right: circleBtn("refresh", "toast", "刷新", 'data-message="记忆已刷新"') })}
      ${scroll(`
        <div class="row"><span class="row-main"><span class="row-title">自动记忆</span><span class="row-sub">注入与提炼</span></span><button class="switch ${state.memoryEnabled ? "on" : ""}" type="button" data-action="toggle-memory" role="switch" aria-checked="${state.memoryEnabled}" aria-label="自动记忆"></button></div>
        <p class="note">开启后，每 6 轮对话会提炼一次偏好，并在新对话中注入。关闭后既不注入，也不再提炼。</p>
        <div class="section-label">已记住 ${state.memories.length} 条</div>
        <div class="list">
          ${state.memories.length ? state.memories.map(([text, time], index) => `
            <div class="row"><span class="row-main"><span class="row-title">${text}</span><span class="row-sub">${time}</span></span>
              <button class="row-action" type="button" data-action="open-dialog" data-dialog="delete-memory" data-index="${index}" aria-label="删除这条记忆">${icon("trash")}</button>
            </div>`).join("") : `<div class="empty"><h3>还没有记忆</h3><p>继续对话，模型会自动记住你的长期偏好。</p></div>`}
        </div>
        ${state.memories.length ? button("全部清空", "open-dialog", { variant: "ghost", size: "small", data: 'data-dialog="clear-memories"' }) : ""}
      `)}`;
  }

  function renderScreen(id) {
    switch (id) {
      case "login": return renderLogin();
      case "pair": return renderPair();
      case "home": return renderHome();
      case "chat": return renderChat();
      case "chats": return renderChats();
      case "tasks": return renderTasks();
      case "task-detail": return renderTaskDetail();
      case "terminals": return renderTerminals();
      case "terminal": return renderTerminal();
      case "profile": return renderProfile();
      case "memories": return renderMemories();
      case "approval": return renderTasks();
      case "workspace": return renderTasks();
      default: return renderHome();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Overlays                                                           */
  /* ------------------------------------------------------------------ */

  const sheetHead = (title, sub = "") =>
    `<div class="sheet-head"><div><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ""}</div>${circleBtn("x", "close-sheet", "关闭")}</div>`;

  function overlayMarkup(id) {
    const overlay = state.overlay || (id === "approval" ? "approval" : id === "workspace" ? "newTask" : null);
    if (!overlay) return "";
    if (overlay === "history") {
      const conversations = state.conversations
        .map(([title, , time]) => [title, time])
        .filter(([title]) => title.toLowerCase().includes(state.historyQuery.trim().toLowerCase()));
      return `<div class="screen-overlay drawer-overlay">
        <button class="sheet-backdrop" type="button" data-action="close-sheet" aria-label="关闭历史记录"></button>
        <aside class="drawer" role="dialog" aria-modal="true" aria-label="对话历史">
          <div class="drawer-top"><span class="drawer-brand">${imgMark("drawer-mark")}ocira</span>${circleBtn("edit", "new-chat", "新建对话")}</div>
          <div class="drawer-search">${icon("search")}<input id="history-search" placeholder="搜索对话" aria-label="搜索对话" /></div>
          <div class="section-label">最近对话</div>
          <nav class="drawer-conversations">
            ${conversations.map(([title, time]) => `<button type="button" class="row drawer-conversation" data-action="open-chat"><span class="row-main"><span class="row-title">${title}</span></span><span class="row-time">${time}</span></button>`).join("")}
            <p class="drawer-empty" ${conversations.length ? "hidden" : ""}>没有找到匹配的对话</p>
          </nav>
          <div class="drawer-bottom">
            ${row({ icon: "home", title: "首页", action: "tab", data: 'data-target="home"' })}
            ${row({ icon: "tasks", title: "任务", action: "tab", data: 'data-target="tasks"' })}
            ${row({ icon: "terminal", title: "终端", action: "tab", data: 'data-target="terminals"' })}
            ${row({ icon: "brain", title: "记忆管理", action: "open-memories" })}
            ${row({ icon: "user", title: "设置与账号", action: "tab", data: 'data-target="profile"' })}
            <div class="account-row compact"><span class="avatar">W</span><span class="row-main"><span class="row-title is-strong">文鑫</span><span class="row-sub">wenxin@ocira.dev</span></span>${pill("Pro")}</div>
          </div>
        </aside>
      </div>`;
    }

    let content = "";
    if (overlay === "chatActions" || overlay === "deviceActions" || overlay === "taskActions") {
      const target = state.actionTarget ?? 0;
      const configs = {
        chatActions: {
          title: state.conversations[target]?.[0] || "对话",
          sub: "云端会话",
          options: [
            ["share", "分享对话", "toast", "已复制分享链接（演示）"],
            ["edit", "重命名", "toast", "重命名（演示）"],
            ["trash", "删除对话", "open-dialog", "delete-chat", "danger"]
          ]
        },
        deviceActions: {
          title: "文鑫的 MacBook Pro",
          sub: "在线 · 端到端加密 v2",
          options: [
            ["laptop", "查看任务", "tab", "tasks"],
            ["shield", "查看配对信息", "toast", "配对码 5 分钟内有效（演示）"],
            ["trash", "移除配对", "open-dialog", "remove-device", "danger"]
          ]
        },
        taskActions: {
          title: state.sessions[state.activeSession]?.title || "会话",
          sub: `${state.sessions[state.activeSession]?.status || ""} · ${state.sessions[state.activeSession]?.project || ""}`,
          options: [
            ["folder", "查看工作树", "toast", "工作树：feat/mobile-push（演示）"],
            ["history", "归档任务", "toast", "已归档（演示）"],
            ["stop", "停止任务", "open-dialog", "stop-task", "danger"]
          ]
        }
      };
      const config = configs[overlay];
      content = `<div class="sheet action-sheet" role="dialog" aria-modal="true" aria-label="${config.title}">
        <div class="sheet-grabber"></div>
        ${sheetHead(config.title, config.sub)}
        <div class="list">
          ${config.options.map(([iconName, label, action, arg, tone]) => `
            <button class="row ${tone === "danger" ? "danger" : ""}" type="button" data-action="${action}" ${action === "open-dialog" ? `data-dialog="${arg}"` : ""} ${action === "toast" ? `data-message="${arg}"` : ""} ${action === "tab" ? `data-target="${arg}"` : ""}>
              ${icon(iconName, "lead")}<span class="row-main"><span class="row-title">${label}</span></span>
            </button>`).join("")}
        </div>
        ${button("取消", "close-sheet", { variant: "secondary" })}
      </div>`;
    } else if (overlay === "model") {
      const session = state.sessions[state.activeSession] || state.sessions[0];
      const models = [
        ["Auto", "跟随桌面端路由，自动选择可用模型"],
        ["DeepSeek V4.1 Flash", "响应快，适合简单改动"],
        ["DeepSeek V4.1 Pro", "复杂代码与多步推理"],
        ["Claude", "长上下文，适合大范围重构"]
      ];
      content = `<div class="sheet" role="dialog" aria-modal="true" aria-label="选择模型">
        <div class="sheet-grabber"></div>
        ${sheetHead("选择模型", "仅影响这个会话，下一条指令生效")}
        <div class="list">
          ${models.map(([name, desc]) => `
            <button class="row option-row ${session.model === name ? "selected" : ""}" type="button" data-action="select-model" data-value="${name}">
              <span class="row-main"><span class="row-title">${name}</span><span class="row-sub">${desc}</span></span>
              ${session.model === name ? icon("check", "row-check") : ""}
            </button>`).join("")}
        </div>
        <p class="note">模型可用性与费率以云网关当前配置为准。</p>
      </div>`;
    } else if (overlay === "tools") {
      const inSession = currentId === "task-detail";
      const tools = [
        ["camera", "拍照", "toast"],
        ["paperclip", "文件", "toast"],
        ["mic", "语音输入", "toast"],
        inSession ? ["sparkles", "选择模型", "model-picker"] : ["tasks", "远程任务", "remote-task-tools"]
      ];
      content = `<div class="sheet" role="dialog" aria-modal="true" aria-label="添加内容">
        <div class="sheet-grabber"></div>
        ${sheetHead("添加内容", inSession ? "附件与模型会作用于当前会话" : "云端对话与远程任务使用不同的执行环境")}
        <div class="tool-grid">
          ${tools.map(([iconName, label, action]) => `
            <button type="button" data-action="${action}" ${action === "toast" ? `data-message="${label}（演示）"` : ""}>${icon(iconName)}<span>${label}</span></button>`).join("")}
        </div>
      </div>`;
    } else if (overlay === "approval") {
      content = state.approvalDecided ? `
        <div class="sheet" role="dialog" aria-modal="true" aria-label="审批已处理">
          <div class="sheet-grabber"></div>
          <div class="result">
            <span class="result-icon">${icon(state.approvalDecided === "approved" ? "check" : "x")}</span>
            <h2>${state.approvalDecided === "approved" ? "已允许执行" : "已拒绝该操作"}</h2>
            <p>${state.approvalDecided === "approved" ? "命令已交回桌面端，任务会继续运行。" : "决策已同步到桌面端，任务将等待你的下一步指令。"}</p>
          </div>
          ${button("返回任务", "close-sheet", { variant: "primary" })}
        </div>` : `
        <div class="sheet" role="dialog" aria-modal="true" aria-label="审批确认">
          <div class="sheet-grabber"></div>
          ${sheetHead("允许执行命令？", "移动端推送联调 · 刚刚")}
          <p class="sheet-text">任务请求运行类型检查。该命令会读取项目文件并生成 TypeScript 诊断，不会修改源码。</p>
          <div class="code-block">$ pnpm --filter @myagent/mobile typecheck</div>
          <div class="list">
            ${row({ icon: "folder", title: "工作区", sub: "~/XORE/my-agent-platform", tag: "div" })}
            ${row({ icon: "git", title: "分支", sub: "feat/mobile-push", time: "工作树隔离", tag: "div" })}
          </div>
          <p class="note">${icon("shield")}请确认命令来自当前任务。允许后此次操作会被审计记录。</p>
          <div class="btn-row">
            ${button("拒绝", "reject-approval", { variant: "secondary" })}
            ${button("允许执行", "approve-approval", { variant: "primary" })}
          </div>
        </div>`;
    } else if (overlay === "newTask") {
      content = `<div class="sheet" role="dialog" aria-modal="true" aria-label="发起新任务">
        <div class="sheet-grabber"></div>
        ${sheetHead("发起新任务", "在已连接的桌面端执行")}
        <div class="section-label">工作区</div>
        <div class="list">
          ${state.projects.map(([name, path]) => `
            <button class="row option-row ${state.workspace === name ? "selected" : ""}" type="button" data-action="select-workspace" data-value="${name}">
              <span class="row-main"><span class="row-title">${name}</span><span class="row-sub">${path}</span></span>
              ${state.workspace === name ? icon("check", "row-check") : ""}
            </button>`).join("")}
        </div>
        <div class="section-label">执行方式</div>
        <div class="chips">
          <button class="chip ${state.isolation === "local" ? "active" : ""}" type="button" data-action="isolation" data-value="local">项目目录执行</button>
          <button class="chip ${state.isolation === "worktree" ? "active" : ""}" type="button" data-action="isolation" data-value="worktree">工作树隔离</button>
        </div>
        <p class="note">${state.isolation === "worktree" ? "创建独立分支与目录，改动确认后再合回当前分支。" : "直接在所选项目目录中执行，请确保当前工作区已保存。"}</p>
        <div class="field"><label for="task-prompt">任务指令</label><textarea class="input textarea" id="task-prompt" placeholder="例如：修复推送注册逻辑，并补充测试">${esc(state.prompt)}</textarea></div>
        ${row({ icon: "cpu", title: "模型", time: "Auto · 进入会话后可切换", tag: "div" })}
        ${button("派发任务", "dispatch-task", { variant: "primary" })}
      </div>`;
    }
    return `<div class="screen-overlay"><button class="sheet-backdrop" type="button" data-action="close-sheet" aria-label="关闭弹层"></button>${content}</div>`;
  }

  /* Centered confirmation: cancel is the default (Esc and backdrop both cancel), destructive action is red. */
  function dialogMarkup() {
    const dialog = state.dialog;
    if (!dialog) return "";
    const def = DIALOGS[dialog.type];
    if (!def) return "";
    return `<div class="dialog-overlay">
      <button class="sheet-backdrop" type="button" data-action="cancel-dialog" aria-label="取消"></button>
      <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dlg-title" aria-describedby="dlg-desc">
        <div class="dialog-body"><h2 id="dlg-title">${def.title}</h2><p id="dlg-desc">${def.message}</p></div>
        <div class="dialog-actions">
          <button type="button" data-action="cancel-dialog">取消</button>
          <button type="button" class="destructive" data-action="confirm-dialog">${def.confirm}</button>
        </div>
      </div>
    </div>`;
  }

  /* ------------------------------------------------------------------ */
  /* Atlas content                                                      */
  /* ------------------------------------------------------------------ */

  function renderFlow() {
    const nodes = [
      ["login", "01", "登录账号", "邮箱 / 手机 / 第三方"],
      ["pair", "02", "配对设备", "扫码 / 粘贴链接"],
      ["home", "03", "开始对话", "问候与建议"],
      ["workspace", "04", "派发任务", "工作区与隔离"],
      ["approval", "05", "人工决策", "命令 / Diff"],
      ["terminal", "06", "接管终端", "只读与输入租约"]
    ];
    document.getElementById("flow-track").innerHTML = nodes.map(([id, no, title, sub]) => `
      <button class="flow-node" data-open="${id}" type="button">
        <span class="flow-index">${no}</span><strong>${title}</strong><small>${sub}</small>${icon("arrow-right")}
      </button>`).join("");
  }

  function renderScreenGrid() {
    const grid = document.getElementById("screen-grid");
    grid.innerHTML = screens.map((screen, index) => `
      <article class="screen-card" data-category="${screen.category}" style="animation-delay:${Math.min(index * 35, 280)}ms">
        <div class="screen-preview">
          ${screenFrame(screen.id, false)}
          <button class="screen-open" data-open="${screen.id}" type="button">打开可交互原型${icon("arrow-right")}</button>
        </div>
        <div class="screen-info"><span class="screen-index">${screen.no}</span><div><h3>${screen.name}</h3><p>${screen.desc}</p></div><span class="screen-route">${screen.route.split(" ")[0]}</span></div>
      </article>`).join("");
  }

  function renderComponents() {
    const board = document.getElementById("component-board");
    const demo = (label, variant) => button(label, "toast", { variant, size: "small", data: `data-message="${label}（组件演示）"` });
    board.innerHTML = `
      <section class="component-panel span-4">
        <h3>按钮 Buttons</h3><p>主按钮为墨黑实心，次按钮为浅灰实心，危险操作为红色文字。页面每屏只保留一个主按钮。</p>
        <div class="demo-scope">
          <div class="demo-row">${demo("主要操作", "primary")}${demo("次要操作", "secondary")}</div>
          <div class="demo-row">${demo("幽灵按钮", "ghost")}${demo("危险操作", "danger")}</div>
          <div class="demo-row">${demo("禁用", "secondary")}</div>
        </div>
      </section>
      <section class="component-panel span-4">
        <h3>输入与选择</h3><p>输入框白底细描边，聚焦时描边变为墨黑；筛选与模式切换使用胶囊。</p>
        <div class="demo-scope">
          <div class="demo-field-grid">
            <div class="field"><label>邮箱</label><input class="input" value="wenxin@ocira.dev" /></div>
            <div class="field"><label>验证码</label><input class="input" value="246810" /></div>
          </div>
          <div class="chips"><button class="chip active">全部</button><button class="chip">进行中</button><button class="chip">已结束</button></div>
          <div class="demo-row">${pill("在线", "green", true)}${pill("待审批", "amber", true)}${pill("只读")}${pill("失败", "red")}</div>
        </div>
      </section>
      <section class="component-panel span-4">
        <h3>顶部栏与 Tab</h3><p>左上角是圆形侧栏按钮，右上角是「新建 / 更多」胶囊；Tab 只有图标，选中项带灰色胶囊底。</p>
        <div class="demo-scope">
          <div class="demo-row">${circleBtn("sidebar", "toast", "侧栏", 'data-message="组件演示"')}${circleBtn("edit", "toast", "新建", 'data-message="组件演示"')}${circleBtn("more", "toast", "更多", 'data-message="组件演示"')}</div>
          <div class="demo-tabbar"><span class="tab-item active"><span class="tab-icon">${icon("home")}</span></span><span class="tab-item"><span class="tab-icon">${icon("tasks")}</span></span><span class="tab-item"><span class="tab-icon">${icon("terminal")}</span></span><span class="tab-item"><span class="tab-icon">${icon("user")}</span></span></div>
        </div>
      </section>
      <section class="component-panel span-7">
        <h3>对话输入器 Composer</h3><p>收起时是一行胶囊：加号、占位文字、麦克风。聚焦后展开为两行，第二行是加号与麦克风；输入器里不出现模型选择，模型在任务会话顶部切换。</p>
        <div class="demo-scope">
          ${composer({ placeholder: "问点什么", fieldId: "component-chat-input" })}
          ${composer({ value: "帮我检查推送链路", fieldId: "component-chat-input-2" })}
        </div>
      </section>
      <section class="component-panel span-5">
        <h3>消息与列表行</h3><p>用户消息是浅蓝气泡，助手回复是白底正文；列表行只有文字、时间和细分隔线。</p>
        <div class="demo-scope">
          <div class="msg-user">帮我检查移动端推送链路</div>
          <div class="msg-assistant"><p>可以按「在线通知」和「离线推送」两条链路验证。</p></div>
          <div class="msg-actions">${icon("copy")}${icon("volume")}${icon("thumbs-up")}${icon("thumbs-down")}${icon("refresh")}${icon("share")}</div>
          <div class="list">${sessionRow(state.sessions[0], 0)}</div>
        </div>
      </section>
      <section class="component-panel span-7">
        <h3>代码块与终端</h3><p>命令、Diff 和终端输出共用同一套深色容器，页面其余部分保持纯白。</p>
        <div class="demo-scope">
          <div class="code-block"><span class="cm">// 确认权限与当前配对设备</span>
<span class="kw">await</span> notifications.registerPush(token);</div>
          <div class="code-block diff"><span class="add">+ await Notifications.registerDeviceAsync();</span>
<span class="del">- const token = await getExpoPushToken();</span></div>
        </div>
      </section>
      <section class="component-panel span-5">
        <h3>反馈与空状态</h3><p>错误与说明用正文表达，空状态提供下一步动作。</p>
        <div class="demo-scope">
          <div class="empty"><h3>没有打开的终端</h3><p>在桌面端打开一个交互终端后，即可在这里镜像。</p>${demo("刷新列表", "secondary")}</div>
          <div class="demo-row">${demo("开关", "secondary")}<button class="switch on" data-action="demo-switch" role="switch" aria-checked="true" aria-label="示例开关"></button><button class="switch" data-action="demo-switch" role="switch" aria-checked="false" aria-label="示例开关"></button></div>
        </div>
      </section>
      <section class="component-panel span-7">
        <h3>确认弹窗 Dialog</h3><p>破坏性操作必须先确认。取消是默认动作：Esc 与点击遮罩都等于取消。确认按钮用红色并写出具体动作，不用「确定」。</p>
        <div class="demo-scope demo-dialog">
          <div class="dialog static">
            <div class="dialog-body"><h2>删除对话？</h2><p>此对话及其消息将被永久删除，无法恢复。</p></div>
            <div class="dialog-actions">
              <button type="button" data-action="toast" data-message="取消（组件演示）">取消</button>
              <button type="button" class="destructive" data-action="toast" data-message="删除（组件演示）">删除</button>
            </div>
          </div>
          <ul class="demo-rules">
            <li>标题用问句，说明用一句白话讲清后果与是否可恢复。</li>
            <li>同一时刻只出现一个确认弹窗；它可以叠在操作列表之上。</li>
            <li>确认后用轻提示反馈结果，不自动跳转到无关页面。</li>
          </ul>
        </div>
      </section>
      <section class="component-panel span-5">
        <h3>操作列表 Action sheet</h3><p>一个对象的多项操作放进底部列表，破坏性项放在最后并用红色，底部保留独立的取消按钮。</p>
        <div class="demo-scope">
          <div class="sheet static action-sheet">
            <div class="sheet-grabber"></div>
            <div class="sheet-head"><div><h2>整理本周产品演示脚本</h2><p>云端会话</p></div></div>
            <div class="list">
              <div class="row">${icon("share", "lead")}<span class="row-main"><span class="row-title">分享对话</span></span></div>
              <div class="row">${icon("edit", "lead")}<span class="row-main"><span class="row-title">重命名</span></span></div>
              <div class="row danger">${icon("trash", "lead")}<span class="row-main"><span class="row-title">删除对话</span></span></div>
            </div>
            ${demo("取消", "secondary")}
          </div>
        </div>
      </section>
      <section class="component-panel span-12">
        <h3>玻璃登录卡 Glass card</h3><p>登录页是唯一使用毛玻璃的页面：半透明白色、背景模糊、细高光描边；每种登录方式都带对应图标。</p>
        <div class="demo-scope demo-login">
          <div class="demo-login-stage">
            <div class="demo-login-backdrop" aria-hidden="true"><i class="blob blob-one"></i><i class="blob blob-two"></i><i class="blob blob-three"></i></div>
            <div class="glass-card static">
              <div class="auth-head">${imgMark("auth-logo")}<h1>登录 ocira</h1><p>一个账号通 Web、桌面端与手机端</p></div>
              <div class="field"><label>邮箱地址</label><div class="field-icon">${icon("mail")}<input class="input with-icon" value="wenxin@ocira.dev" aria-label="示例邮箱" /></div></div>
              ${button("继续", "toast", { variant: "primary", data: 'data-message="继续（组件演示）"' })}
              <div class="auth-divider"><span>或</span></div>
              <div class="method-list">
                <button class="method-btn" type="button" data-action="toast" data-message="组件演示">${icon("google")}<span>使用 Google 账户继续</span></button>
                <button class="method-btn" type="button" data-action="toast" data-message="组件演示">${icon("apple")}<span>使用 Apple 账户继续</span></button>
                <button class="method-btn" type="button" data-action="toast" data-message="组件演示">${icon("microsoft")}<span>使用 Microsoft 账户继续</span></button>
              </div>
            </div>
          </div>
          <ul class="demo-rules">
            <li>卡片：白色 58% 不透明度，背景模糊 28px，1px 高光描边，圆角 28。</li>
            <li>背景：三个低饱和色块，18–22 秒缓慢漂移；开启「减弱动态效果」后静止。</li>
            <li>入场：卡片上移并淡入 500ms；步骤切换 280ms。</li>
            <li>图标：邮箱、手机号为线性图标；Google、Apple、Microsoft、GitHub 使用各自品牌图形。</li>
            <li>登录完成后回到纯白界面，毛玻璃不扩散到其他页面。</li>
          </ul>
        </div>
      </section>`;
  }

  function renderMotion() {
    const motions = [
      ["press", "按压与触感", "0.97 缩放 · 120 ms · Light impact", `<button class="btn primary">按下试试</button>`],
      ["sheet", "底部抽屉", "遮罩淡入 220 ms · 面板上滑 340 ms", `<div class="sheet static"><div class="sheet-grabber"></div><div class="sheet-head"><h2>选择工作区</h2><p>从桌面端项目列表中选择</p></div></div>`],
      ["success", "审批完成", "确认标记弹性出现 · 420 ms", `<span class="result-icon">${icon("check")}</span>`],
      ["typing", "流式生成", "三点依次起伏 · 1.2 s 循环 · 尊重减弱动效", `<div class="typing-dots" style="transform:scale(1.8)"><i></i><i></i><i></i></div>`]
    ];
    document.getElementById("motion-grid").innerHTML = motions.map(([id, title, desc, demo]) => `
      <article class="motion-card">
        <div class="motion-stage" data-motion-stage="${id}">${demo}</div>
        <div class="motion-info"><h3>${title}</h3><p>${desc}</p><button class="motion-replay" data-replay="${id}">${icon("refresh")}重播动效</button></div>
      </article>`).join("");
  }

  function renderTokens() {
    const colors = [
      ["页面底色", "#FFFFFF", "--p-bg"], ["输入器 / 次按钮", "#F4F4F4", "--p-surface-2"],
      ["墨黑文字", "#0D0D0D", "--p-ink"], ["次要文字", "#5D5D5D", "--p-muted"],
      ["用户气泡", "#E9F3FD", "--p-blue-soft"], ["气泡文字", "#2F6FD0", "--p-blue"],
      ["在线状态", "#10A37F", "--p-green"], ["代码 / 终端", "#0D0D0D", "--p-code"],
      ["深色底", "#212121", "dark bg"], ["深色表面", "#2F2F2F", "dark surface"]
    ];
    document.getElementById("swatches").innerHTML = colors.map(([name, hex, token]) => `
      <button class="swatch" data-action="copy-color" data-color="${hex}" title="点击复制 ${hex}">
        <span class="swatch-color" style="background:${hex}"></span><span class="swatch-info"><strong>${name}</strong><code>${hex} · ${token}</code></span>
      </button>`).join("");
  }

  /* ------------------------------------------------------------------ */
  /* Player and navigation                                              */
  /* ------------------------------------------------------------------ */

  const player = document.getElementById("prototype-player");
  const stage = document.getElementById("player-stage");
  let currentId = "home";
  let lastFocused = null;

  function renderPlayerNav() {
    document.getElementById("player-nav").innerHTML = screens.map((screen) => `
      <button type="button" class="${screen.id === currentId ? "active" : ""}" data-open="${screen.id}"><span>${screen.no}</span>${screen.name}</button>`).join("");
  }

  function renderInspector() {
    const screen = byId[currentId];
    document.getElementById("player-page-title").textContent = screen.name;
    document.getElementById("player-page-group").textContent = `${screen.group} · 可交互原型`;
    document.getElementById("player-inspector").innerHTML = `
      <span class="inspector-route">${screen.route}</span>
      <h2>${screen.name}</h2>
      <p class="inspector-desc">${screen.desc}</p>
      <div class="inspector-section"><h3>设计意图</h3><ul>${screen.notes.map((note) => `<li>${note}</li>`).join("")}</ul></div>
      <div class="inspector-section"><h3>用到的组件</h3><p style="font-size:11px;line-height:1.8;color:var(--muted)">${screen.components.join(" / ")}</p></div>
      <div class="inspector-section"><h3>可体验的状态</h3><div class="inspector-state-buttons">
        ${screen.states.map(([label, action, attrs = ""]) => `<button data-inspector-action="${action}" ${attrs} type="button">${label} ↗</button>`).join("")}
      </div></div>
      <div class="inspector-section"><h3>实现映射</h3><code>${screen.id === "home" || screen.id === "chat" ? "app/(tabs)/index.tsx" : screen.id === "approval" || screen.id === "workspace" ? "app/(tabs)/tasks.tsx + Sheet" : `app${screen.route.startsWith("/") && !screen.route.includes("·") ? screen.route.split(" ")[0] : "/(tabs)"}`}</code></div>`;
  }

  function fitPlayerDevice() {
    const frame = stage.querySelector(".device-frame");
    if (!frame) return;
    const rect = stage.getBoundingClientRect();
    const scale = Math.max(.58, Math.min(.9, (rect.height - 66) / 864, (rect.width - 46) / 414));
    frame.style.setProperty("--scale", scale.toFixed(3));
  }

  function renderPlayer(preserveScroll = false) {
    const previousScroll = preserveScroll ? stage.querySelector(".scroll-area")?.scrollTop || 0 : 0;
    stage.innerHTML = `<div id="player-device-slot">${screenFrame(currentId, true)}</div><div class="prototype-help">可直接点击手机界面 · Esc 关闭弹层</div>`;
    if (preserveScroll) {
      const area = stage.querySelector(".scroll-area");
      if (area) area.scrollTop = previousScroll;
    }
    renderPlayerNav();
    renderInspector();
    fitPlayerDevice();
  }

  function openPlayer(id = "home") {
    lastFocused = document.activeElement;
    currentId = byId[id] ? id : "home";
    state.overlay = null;
    state.approvalDecided = null;
    player.hidden = false;
    document.body.style.overflow = "hidden";
    renderPlayer();
    document.getElementById("exit-player").focus({ preventScroll: true });
  }

  function closePlayer() {
    player.hidden = true;
    document.body.style.overflow = "";
    lastFocused?.focus?.({ preventScroll: true });
  }

  function navigate(id) {
    if (!byId[id]) return;
    currentId = id;
    state.overlay = null;
    state.approvalDecided = null;
    renderPlayer();
  }

  function toast(message) {
    const region = document.getElementById("toast-region");
    const el = document.createElement("div");
    el.className = "ds-toast";
    el.textContent = message;
    region.appendChild(el);
    setTimeout(() => el.remove(), 2400);
  }

  function phoneToast(message) {
    const screen = stage.querySelector(".screen");
    if (!screen) return toast(message);
    screen.querySelector(".phone-toast")?.remove();
    const el = document.createElement("div");
    el.className = "phone-toast";
    el.textContent = message;
    screen.appendChild(el);
    setTimeout(() => el.remove(), 1900);
  }

  function setAppearance(value) {
    state.appearance = value;
    if (value === "system") {
      delete document.documentElement.dataset.theme;
    } else {
      document.documentElement.dataset.theme = value;
    }
    renderPlayer(true);
    toast(`外观：${value === "system" ? "跟随系统" : value === "light" ? "浅色" : "深色"}`);
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                             */
  /* ------------------------------------------------------------------ */

  document.addEventListener("click", (event) => {
    const openTarget = event.target.closest("[data-open]");
    if (openTarget) {
      openPlayer(openTarget.dataset.open);
      return;
    }
    const inspectorButton = event.target.closest("[data-inspector-action]");
    if (inspectorButton) {
      runAction(inspectorButton.dataset.inspectorAction, inspectorButton);
      return;
    }
    const replay = event.target.closest("[data-replay]");
    if (replay) {
      const stageDemo = document.querySelector(`[data-motion-stage="${replay.dataset.replay}"]`);
      if (stageDemo) {
        const animated = stageDemo.querySelector(".result-icon, .sheet, .typing-dots, .btn");
        if (animated) {
          animated.style.animation = "none";
          void stageDemo.offsetWidth;
          animated.style.animation = "";
        }
        if (replay.dataset.replay === "press") {
          stageDemo.querySelector(".btn")?.animate([{ transform: "scale(1)" }, { transform: "scale(.95)" }, { transform: "scale(1)" }], { duration: 360, easing: "cubic-bezier(.2,.8,.2,1)" });
        }
      }
      return;
    }
    const swatch = event.target.closest("[data-action='copy-color']");
    if (swatch) {
      const color = swatch.dataset.color;
      navigator.clipboard?.writeText(color).then(() => toast(`已复制 ${color}`)).catch(() => toast(color));
      return;
    }
    const filter = event.target.closest("[data-filter]");
    if (filter) {
      document.querySelectorAll("[data-filter]").forEach((item) => item.classList.toggle("active", item === filter));
      const value = filter.dataset.filter;
      document.querySelectorAll(".screen-card").forEach((card) => {
        card.hidden = value !== "all" && card.dataset.category !== value;
      });
      return;
    }
    const actionTarget = event.target.closest("[data-action]");
    if (!actionTarget) return;
    runAction(actionTarget.dataset.action, actionTarget);
  });

  const inStage = (el) => !!el?.closest?.("#player-stage");
  const stageField = (baseId) => stage.querySelector(`[id^="${baseId}-"]`);

  document.addEventListener("input", (event) => {
    if (!inStage(event.target)) return;
    if (event.target.id.startsWith("chat-input")) {
      state.chatDraft = event.target.value;
      const composerEl = event.target.closest(".composer");
      const hasText = Boolean(event.target.value.trim());
      composerEl?.classList.toggle("has-draft", hasText);
      const send = composerEl?.querySelector('[data-action="send-chat"]');
      const voice = composerEl?.querySelector(".composer-send.is-voice");
      const stop = composerEl?.querySelector(".composer-send.is-stop");
      if (stop?.hidden === false) return;
      if (send) send.hidden = !hasText;
      if (voice) voice.hidden = hasText;
    }
    if (event.target.id.startsWith("task-prompt")) state.prompt = event.target.value;
    if (event.target.id.startsWith("terminal-command")) state.terminalDraft = event.target.value;
    if (event.target.id.startsWith("history-search")) {
      state.historyQuery = event.target.value;
      const query = state.historyQuery.trim().toLowerCase();
      stage.querySelectorAll(".drawer-conversation").forEach((item) => {
        item.hidden = !item.textContent.toLowerCase().includes(query);
      });
      const empty = stage.querySelector(".drawer-empty");
      if (empty) empty.hidden = query.length === 0 || [...stage.querySelectorAll(".drawer-conversation")].some((item) => !item.hidden);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target.id.startsWith("terminal-command") && !event.shiftKey) {
      event.preventDefault();
      runAction("send-terminal", event.target);
      return;
    }
    if (event.key === "Enter" && event.target.id.startsWith("chat-input") && !event.shiftKey) {
      event.preventDefault();
      runAction("send-chat", event.target);
      return;
    }
    if (event.key === "Escape" && !player.hidden) {
      if (state.dialog) {
        runAction("cancel-dialog", event.target);
      } else if (state.overlay || ["approval", "workspace"].includes(currentId)) {
        runAction("close-sheet", event.target);
      } else {
        closePlayer();
      }
    }
    if (!player.hidden && !["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
      const index = screens.findIndex((screen) => screen.id === currentId);
      if (event.key === "ArrowRight") navigate(screens[(index + 1) % screens.length].id);
      if (event.key === "ArrowLeft") navigate(screens[(index - 1 + screens.length) % screens.length].id);
    }
  });

  function runAction(action, el) {
    if (!inStage(el) && el.closest?.("#component-board") && !["toast", "demo-switch"].includes(action)) {
      toast("组件静态演示；完整交互请打开页面原型");
      return;
    }
    switch (action) {
      case "tab": {
        const map = { home: "home", tasks: "tasks", terminals: "terminals", profile: "profile", chat: "home" };
        navigate(map[el.dataset.target] || el.dataset.target);
        break;
      }
      case "back": {
        if (currentId === "chat") navigate("home");
        else if (currentId === "chats") navigate("home");
        else if (currentId === "task-detail") navigate("tasks");
        else if (currentId === "terminal") navigate("terminals");
        else if (currentId === "memories") navigate("profile");
        else if (currentId === "pair") navigate("home");
        else navigate("home");
        break;
      }
      case "open-chat": state.chatStarted = true; state.chatStreaming = false; state.overlay = null; navigate("chat"); break;
      case "back-chat": navigate("chat"); break;
      case "new-chat": state.chatStarted = false; state.chatDraft = ""; state.chatPrompt = ""; state.chatTitle = ""; state.chatStreaming = false; state.overlay = null; navigate("chat"); break;
      case "open-chats": navigate("chats"); break;
      case "open-history": state.returnScreen = currentId; state.historyQuery = ""; state.overlay = "history"; renderPlayer(true); break;
      case "open-task": state.activeSession = 0; state.sessionLog = []; navigate("task-detail"); break;
      case "open-session": state.activeSession = Number(el.dataset.index) || 0; state.sessionLog = []; navigate("task-detail"); break;
      case "open-terminal": navigate("terminal"); break;
      case "open-memories": state.overlay = null; navigate("memories"); break;
      case "toggle-device": state.deviceExpanded = !state.deviceExpanded; renderPlayer(true); break;
      case "filter": state.taskFilter = el.dataset.value || "all"; renderPlayer(true); break;
      case "select-project": {
        const value = el.dataset.value;
        state.taskProject = value && value !== state.taskProject ? value : "all";
        renderPlayer(true);
        break;
      }
      case "home-prompt":
        state.chatDraft = el.dataset.prompt || "";
        state.chatStarted = false;
        navigate("chat");
        phoneToast("已填入输入框，点击发送");
        break;
      case "model-picker": state.returnScreen = currentId; state.overlay = "model"; renderPlayer(true); break;
      case "select-model": {
        const session = state.sessions[state.activeSession] || state.sessions[0];
        session.model = el.dataset.value;
        state.overlay = null;
        renderPlayer(true);
        phoneToast(`本会话模型：${session.model}`);
        break;
      }
      case "toggle-tools": state.returnScreen = currentId; state.overlay = "tools"; renderPlayer(true); break;
      case "remote-task-tools": state.overlay = null; currentId = "workspace"; state.overlay = "newTask"; renderPlayer(true); break;
      case "open-approval": state.returnScreen = ["home", "task-detail"].includes(currentId) ? currentId : "tasks"; currentId = "approval"; state.overlay = "approval"; state.approvalDecided = null; renderPlayer(true); break;
      case "close-sheet": {
        const draft = stageField("task-prompt")?.value.trim() || state.prompt.trim();
        if (state.overlay === "newTask" && draft && !state.dialog) {
          state.dialog = { type: "discard-task", index: null };
          renderPlayer(true);
          break;
        }
        const wasHistory = state.overlay === "history";
        state.overlay = null;
        state.approvalDecided = null;
        state.dialog = null;
        if (["approval", "workspace"].includes(currentId)) currentId = state.returnScreen || "tasks";
        if (wasHistory && byId[state.returnScreen]) currentId = state.returnScreen;
        renderPlayer(true);
        break;
      }
      case "chat-actions": state.actionTarget = Number(el.dataset.index) || 0; state.overlay = "chatActions"; renderPlayer(true); break;
      case "device-actions": state.overlay = "deviceActions"; renderPlayer(true); break;
      case "task-actions": state.overlay = "taskActions"; renderPlayer(true); break;
      case "open-dialog":
        state.dialog = {
          type: el.dataset.dialog,
          index: el.dataset.index !== undefined ? Number(el.dataset.index) : (state.overlay === "chatActions" ? state.actionTarget : null)
        };
        renderPlayer(true);
        break;
      case "cancel-dialog": state.dialog = null; renderPlayer(true); break;
      case "confirm-dialog": {
        const def = DIALOGS[state.dialog?.type];
        const index = state.dialog?.index;
        state.dialog = null;
        if (def) runAction(def.action, { dataset: { index } });
        break;
      }
      case "do-delete-chat": {
        const index = Number(el?.dataset?.index);
        const [title] = state.conversations[index] || [];
        state.conversations.splice(index, 1);
        state.overlay = null;
        state.chatStarted = false;
        renderPlayer(true);
        phoneToast(title ? `已删除「${title}」` : "对话已删除");
        break;
      }
      case "do-clear-cloud": state.conversations = []; state.memories = []; renderPlayer(true); phoneToast("云端对话数据已清空"); break;
      case "do-logout": state.overlay = null; state.loginStep = "email"; currentId = "login"; renderPlayer(); phoneToast("已退出登录（演示）"); break;
      case "do-remove-device": state.devicePaired = false; state.overlay = null; renderPlayer(true); phoneToast("设备已移除"); break;
      case "do-delete-memory": state.memories.splice(Number(el?.dataset?.index), 1); renderPlayer(true); phoneToast("记忆已删除"); break;
      case "do-clear-memories": state.memories = []; renderPlayer(true); phoneToast("记忆已清空"); break;
      case "do-stop-task": {
        const session = state.sessions[state.activeSession];
        if (session) { session.running = false; session.status = "已停止"; session.dot = "gray"; session.time = "刚刚"; }
        state.overlay = null;
        renderPlayer(true);
        phoneToast("任务已停止（演示）");
        break;
      }
      case "do-discard-task": state.prompt = ""; state.overlay = null; currentId = state.returnScreen || "tasks"; renderPlayer(true); break;
      case "new-task": state.returnScreen = ["home", "task-detail"].includes(currentId) ? currentId : "tasks"; currentId = "workspace"; state.overlay = "newTask"; renderPlayer(true); break;
      case "send-code": {
        const byPhone = state.loginMethod === "phone";
        const value = stageField(byPhone ? "login-phone" : "login-email")?.value.trim() || "";
        const valid = byPhone ? /^\+?[\d\s-]{6,20}$/.test(value) : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
        if (!valid) {
          phoneToast(byPhone ? "请输入正确的手机号码" : "请输入正确的邮箱地址");
          return;
        }
        state.loginStep = "code";
        renderPlayer();
        phoneToast("验证码已发送 · 演示码 246810");
        break;
      }
      case "change-email": state.loginStep = "email"; renderPlayer(); break;
      case "login-phone": state.loginMethod = "phone"; renderPlayer(); break;
      case "login-email": state.loginMethod = "email"; renderPlayer(); break;
      case "login-code": state.loginStep = "code"; renderPlayer(); break;
      case "fill-code": state.loginStep = "code"; renderPlayer(); break;
      case "submit-code": {
        const code = stageField("login-code")?.value || "";
        if (!/^\d{6}$/.test(code)) {
          phoneToast("请输入 6 位数字验证码");
          return;
        }
        phoneToast("登录成功");
        setTimeout(() => navigate("home"), 450);
        break;
      }
      case "simulate-pair":
        phoneToast("已识别演示二维码");
        setTimeout(() => navigate("tasks"), 650);
        break;
      case "suggestion": {
        const suggestions = ["解释这段代码的作用", "给这个函数写单元测试", "把 README 改成中英双语"];
        state.chatDraft = suggestions[Number(el.dataset.index) || 0];
        state.chatStarted = false;
        renderPlayer();
        phoneToast("已填入输入框，点击发送");
        break;
      }
      case "send-chat": {
        const input = stageField("chat-input")?.value.trim() || state.chatDraft;
        if (!input) { phoneToast("先输入一条消息"); return; }
        state.chatPrompt = input;
        state.chatTitle = input.length > 16 ? `${input.slice(0, 16)}…` : input;
        state.chatDraft = "";
        state.chatStarted = true;
        state.chatStreaming = true;
        state.overlay = null;
        currentId = "chat";
        renderPlayer();
        setTimeout(() => {
          if (currentId !== "chat" || !state.chatStreaming) return;
          state.chatStreaming = false;
          renderPlayer(true);
        }, 1500);
        break;
      }
      case "stop-chat": state.chatStreaming = false; renderPlayer(true); phoneToast("已停止生成"); break;
      case "follow-up": {
        const input = stageField("follow-up-input")?.value.trim();
        if (!input) { phoneToast("先输入要执行的指令"); return; }
        const session = state.sessions[state.activeSession];
        state.sessionLog.unshift(
          { type: "event", title: "指令已发送", sub: `${session?.project || ""} · ${session?.model || "Auto"} · 桌面端开始执行`, dot: "green", time: "刚刚" },
          { type: "user", text: input }
        );
        if (session) { session.running = true; session.status = "执行中"; session.dot = "green"; session.time = "刚刚"; }
        renderPlayer(true);
        const area = stage.querySelector(".scroll-area");
        if (area) area.scrollTop = 0;
        phoneToast("指令已发送，桌面端开始执行");
        break;
      }
      case "approve":
      case "approve-approval":
        state.approvalDecided = "approved";
        renderPlayer(true);
        setTimeout(() => { if (state.approvalDecided) { state.overlay = null; currentId = state.returnScreen || "tasks"; state.approvalDecided = null; renderPlayer(true); phoneToast("已允许执行"); } }, 1100);
        break;
      case "reject":
      case "reject-approval":
        state.approvalDecided = "rejected";
        renderPlayer(true);
        setTimeout(() => { if (state.approvalDecided) { state.overlay = null; currentId = state.returnScreen || "tasks"; state.approvalDecided = null; renderPlayer(true); phoneToast("已拒绝操作"); } }, 1100);
        break;
      case "select-workspace": state.workspace = el.dataset.value; renderPlayer(true); break;
      case "isolation": state.isolation = el.dataset.value; renderPlayer(true); break;
      case "dispatch-task": {
        const input = stageField("task-prompt")?.value.trim() || state.prompt;
        if (!input) { phoneToast("请描述要执行的任务"); return; }
        state.prompt = "";
        state.sessions.unshift({
          title: input.length > 18 ? `${input.slice(0, 18)}…` : input,
          project: state.workspace,
          branch: state.isolation === "worktree" ? `wt/${Date.now().toString(36).slice(-4)}` : "当前分支",
          model: "Auto", status: "执行中", dot: "green", running: true, progress: 0, time: "刚刚"
        });
        state.activeSession = 0;
        state.sessionLog = [
          { type: "user", text: input },
          { type: "event", title: "指令已发送", sub: `${state.workspace} · Auto · 桌面端开始执行`, dot: "green", time: "刚刚" }
        ];
        state.overlay = null;
        currentId = "task-detail";
        renderPlayer();
        phoneToast("会话已创建，指令已发送");
        break;
      }
      case "toggle-lease":
        state.terminalLease = !state.terminalLease;
        renderPlayer(true);
        phoneToast(state.terminalLease ? "已获得输入权" : "输入权已释放");
        break;
      case "key":
        if (!state.terminalLease) return;
        if (el.dataset.key === "Ctrl-C") state.terminalLines.push({ type: "muted", text: "^C" });
        phoneToast(`已发送 ${el.dataset.key}`);
        if (el.dataset.key === "Ctrl-C") renderPlayer(true);
        break;
      case "ctrl-c":
        state.terminalLease = true;
        state.terminalLines.push({ type: "muted", text: "^C" });
        renderPlayer(true);
        break;
      case "send-terminal": {
        if (!state.terminalLease) return;
        const input = stageField("terminal-command");
        const command = input?.value.trim() || state.terminalDraft?.trim();
        if (!command) { phoneToast("输入要执行的命令"); return; }
        state.terminalDraft = "";
        state.terminalLines.push({ type: "prompt", text: "~/XORE/my-agent-platform", command: esc(command) });
        if (/test|typecheck/.test(command)) state.terminalLines.push({ type: "green", text: "✓ command completed successfully (demo)" });
        renderPlayer(true);
        break;
      }
      case "appearance": setAppearance(el.dataset.value); break;
      case "toggle-memory": state.memoryEnabled = !state.memoryEnabled; renderPlayer(true); break;
      case "delete-conversation": phoneToast("点按「…」可分享、重命名或删除对话"); break;
      case "toggle-push": state.pushEnabled = !state.pushEnabled; renderPlayer(true); phoneToast(state.pushEnabled ? "在线通知已开启" : "在线通知已关闭"); break;
      case "demo-switch": {
        const on = el.classList.toggle("on");
        el.setAttribute("aria-checked", String(on));
        break;
      }
      case "toast": toast(el.dataset.message || "这是原型演示"); break;
      default: break;
    }
  }

  document.getElementById("exit-player").addEventListener("click", closePlayer);
  document.getElementById("player-prev").addEventListener("click", () => {
    const index = screens.findIndex((screen) => screen.id === currentId);
    navigate(screens[(index - 1 + screens.length) % screens.length].id);
  });
  document.getElementById("player-next").addEventListener("click", () => {
    const index = screens.findIndex((screen) => screen.id === currentId);
    navigate(screens[(index + 1) % screens.length].id);
  });
  document.getElementById("player-theme").addEventListener("click", () => {
    const dark = document.documentElement.dataset.theme === "dark";
    document.documentElement.dataset.theme = dark ? "light" : "dark";
  });
  ["open-prototype", "hero-prototype", "footer-prototype"].forEach((id) => {
    document.getElementById(id).addEventListener("click", () => openPlayer("login"));
  });
  document.getElementById("theme-toggle").addEventListener("click", () => {
    const isDark = document.documentElement.dataset.theme === "dark" ||
      (!document.documentElement.dataset.theme && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.dataset.theme = isDark ? "light" : "dark";
  });

  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(fitPlayerDevice, 80);
  });

  /* Capture mode: ?capture=home renders one 390pt screen at 1x for visual QA / export. */
  const params = new URLSearchParams(location.search);
  if (params.get("theme") === "dark" || params.get("theme") === "light") {
    document.documentElement.dataset.theme = params.get("theme");
  }
  if (params.get("appearance") === "dark" || params.get("appearance") === "light") {
    state.appearance = params.get("appearance");
  }
  if (params.has("approval")) state.overlay = "approval";
  if (params.has("new-task")) state.overlay = "newTask";
  if (params.has("history")) state.overlay = "history";
  if (params.has("model")) state.overlay = "model";
  if (params.has("tools")) state.overlay = "tools";
  if (params.has("chat-actions")) state.overlay = "chatActions";
  if (params.has("device-actions")) state.overlay = "deviceActions";
  if (params.has("task-actions")) state.overlay = "taskActions";
  if (params.get("dialog")) state.dialog = { type: params.get("dialog"), index: 0 };
  if (params.has("login-code")) state.loginStep = "code";
  if (params.has("login-phone")) state.loginMethod = "phone";
  if (params.get("project")) state.taskProject = params.get("project");
  if (params.has("device")) state.deviceExpanded = true;
  const capture = params.get("capture");
  if (capture === "chat" && params.has("conversation")) state.chatStarted = true;
  if (capture && byId[capture]) {
    document.body.classList.add("capture-mode");
    const style = document.createElement("style");
    style.textContent = `body.capture-mode{background:transparent!important}body.capture-mode>:not(#capture-root){display:none!important}.capture-root{position:static!important;left:0!important;display:block!important}.capture-root .device-frame{--scale:1!important;margin:0!important}.capture-root .device{box-shadow:none!important;border-radius:0!important;padding:0!important;width:390px!important;height:844px!important}.capture-root .screen{border-radius:0!important;width:390px!important;height:844px!important}.capture-root .device::before,.capture-root .device::after{display:none}`;
    document.head.appendChild(style);
    const root = document.getElementById("capture-root");
    root.hidden = false;
    root.innerHTML = screenFrame(capture, false);
  }

  /* Initial render */
  renderFlow();
  renderScreenGrid();
  renderComponents();
  renderMotion();
  renderTokens();
  document.getElementById("hero-phone").innerHTML = screenFrame("home", false);

  const prototypeTarget = params.get("prototype");
  if (prototypeTarget && byId[prototypeTarget] && !capture) openPlayer(prototypeTarget);
})();
