# 群聊极简化 · 竞品参考与截图取证清单

状态：待评审｜范围：群头像、会话切换、顶部信息层级、未读与搜索的竞品参考  
配套 PRD：`docs/group-chat-simplification-prd.md`  
说明：本节点浏览器工具只能读取网页文本，不能截取页面图像；所有竞品页面截图均标注「截图待抓取」，未生成任何 `.png` 或伪造素材。

## 1. 结论先行

1. **群头像作为身份主体**：微信长期以成员头像拼图（九宫格）作为默认群头像，群聊列表与聊天顶部都用头像区分群；此次未取得微信官方帮助中心可核验原文，因此仅作为产品惯例参考，不作为功能规格依据（见 2.1 与 4 待抓取）。
2. **对话/话题是群内独立空间**：Telegram Topics 官方公告明确「话题是群内的独立聊天，拥有各自的共享媒体与通知设置」；Zulip 以 channel + topic 组织会话并提供未读/定位；Slack 以线程（thread）围绕具体消息展开并支持单独通知。三者共同点：**消息归属明确、切换入口收敛、未读可辨识**。
3. **顶部只保留身份与关键状态**：参考产品不会把成员列表、进度面板常驻在聊天顶部；成员、进度、设置均为按需打开的二级界面。
4. 我们的现状差异：群头像为按 `group.id` 哈希的图标（`GroupNavigation.tsx`），顶部标题区同时承载群名、项目、执行位置、当前对话、4 个视图页签与 5 个工具按钮，且团队状态栏与成员列表常驻。竞品参考支持本轮「拼图群头像 + 单行顶部 + 扁平群列表 + 顶部下拉切换对话」的方向。

## 2. 竞品核实记录

所有条目均为本轮通过浏览器工具真实访问所得；无法核实的内容明确标注「未核实」，不据搜索摘要下结论。

| 编号 | 产品 / 模块 | 参考点 | 核实到的原文要点 | 来源 URL | 核实状态 |
| --- | --- | --- | --- | --- | --- |
| R1 | Telegram · Topics in Groups | 群内话题即独立聊天空间 | 「Topics function as individual chats within the group – supporting their own shared media and notification settings. Members are free to chat in any topic ... using all their favorite features like polls, pinned messages and bots.」官方公告日期 2022-11-05 | https://telegram.org/blog/topics-in-groups-collectible-usernames | 已读取原文（官方博客） |
| R2 | Slack · Threads | 围绕具体消息的独立讨论与单独通知 | 「Threads help you create organized discussions around specific messages. They let you discuss a topic in more detail without adding clutter to a channel or direct message (DM) conversation.」；支持「Open threads in a new window」，并可按线程设置通知（Get notified about new replies / Turn off notifications） | https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions | 已读取原文（Slack Help Center） |
| R3 | Zulip · Introduction to topics | channel 下的 topic 作为会话索引，配套未读计数与定位 | 帮助中心目录含「Reading strategies」「List of topics in a channel」「Configure unread message counters」「Configure where you land」「Rename a topic」「Resolve a topic」「Searching for messages」；正文为导航结构，具体交互细节未逐篇读取 | https://zulip.com/help/introduction-to-topics | 已打开页面（仅导航与目录，细节未核实） |
| R4 | 微信 · 群聊头像 | 默认群头像由成员头像拼接；群列表以头像+名称区分群 | 未取得微信官方帮助中心原文。可检索到的媒体报道（腾讯新闻、新浪财经等）描述「过去的群头像是群成员头像的九宫格形式」「群聊一多，界面看起来大同小异」，并称微信在 2025 年出现可自定义群头像的玩法（依赖群人数变动刷新群头像）。以上为媒体报道，不是官方规格 | 参考检索命中：https://news.qq.com/rain/a/20250909A04Q7W00 （未读取原文，仅搜索摘要） | **未核实，仅作方向参考** |
| R5 | Telegram / Slack / Zulip 页面截图 | 视觉取证 | 本轮无截图工具，未抓取任何竞品页面截图 | — | **截图待抓取**（见第 4 节） |

### 2.1 对微信参考的边界说明

- 「微信群头像由成员头像拼接」属于用户明确指定的方向，本 PRD 采纳为目标态；但**未从微信官方文档核实**其具体拼接规则（人数分档、头像更新时机、群人数变动后是否定格），因此本 PRD 中的分档与更新规则为**自主定义**，不宣称为微信行为复刻。
- 微信自定义群头像的媒体报道不在本轮方案范围，避免扩大范围。

## 3. 从参考提炼的设计启示

| 参考 | 启示 | 落到本 PRD |
| --- | --- | --- |
| R1 话题是群内独立聊天 | 多对话是群内一级概念，但入口应收敛，不把每个对话铺在侧栏 | 群列表保持扁平；群内对话统一从顶部下拉切换 |
| R1 话题有自己通知设置 | 未读/提醒按对话维度区分 | 未读按「群 × 对话」记录，切换对话可见 |
| R2 线程围绕具体消息、可单独通知 | 搜索命中应能定位到具体对话与消息，而不是只引用 | 搜索覆盖当前群全部对话，命中后切到对应对话并定位消息 |
| R3 未读计数与定位 | 未读与「上次停留在哪」需要持久化，而不是仅内存 | 最近对话持久化恢复；未读游标落库或按账号持久化（待架构确认） |
| R4 微信拼图群头像 | 群头像承担群身份识别，列表与顶部一致 | 群头像改为成员头像拼图，群列表与顶部复用同一组件 |
| 产品惯例（未核实来源） | 会话操作（重命名/删除）放在会话列表项的显式入口，不占顶部常驻按钮 | 重命名/删除收进下拉列表项操作或顶部 ⋯ 菜单 |

## 4. 截图待抓取清单（不伪造）

### 4.1 资产目录与命名规则

- 建议保存目录：`assets/competitors/`（当前仓库尚无此目录，需在有截图能力的环境中创建）。
- 命名：`<产品>-<页面>-<状态>-<宽度>.png`，例如 `wechat-group-list-default-1280.png`。
- 每张截图需记录：产品名、页面、URL、抓取日期、视口/设备、页面状态（是否登录、是否弹层）。

### 4.2 待抓取条目

| 编号 | 产品/页面 | URL | 视口 | 状态要求 | 目标路径 | 裁剪规则 | 取证目的 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | 微信桌面端 · 群聊列表 | 桌面客户端（需登录） | 1280×800 | 默认群列表，展示至少 3 个群头像 | `assets/competitors/wechat-group-list-default-1280.png` | 裁群列表区域，隐去群名与头像中的个人信息（可马赛克） | 拼图群头像辨识度、列表扁平 |
| S2 | 微信桌面端 · 群聊顶部 | 桌面客户端（需登录） | 1280×800 | 打开任一群聊 | `assets/competitors/wechat-group-chat-top-1280.png` | 仅裁顶部标题栏 + 右侧成员面板（若展开） | 顶部单行信息层级 |
| S3 | 微信移动端 · 群聊顶部 | 移动端/模拟器（需登录） | 390×844 | 打开任一群聊 | `assets/competitors/wechat-group-chat-top-390.png` | 裁顶部栏 | 窄屏收敛方式 |
| S4 | Telegram Desktop · 群话题切换 | 桌面端（登录公开超群 TheForum） | 1280×800 | 打开启用 Topics 的群，展开话题列表 | `assets/competitors/telegram-topics-switcher-1280.png` | 裁话题面板 + 顶部栏 | 顶部切换入口与未读 |
| S5 | Telegram Desktop · 话题内顶部 | 同上 | 1280×800 | 停留在某话题内 | `assets/competitors/telegram-topic-chat-1280.png` | 裁顶部栏 | 话题标题与返回入口 |
| S6 | Slack 桌面端 · 线程与通知菜单 | 工作区（公开演示/自建） | 1280×800 | 打开线程并展开三点菜单 | `assets/competitors/slack-thread-menu-1280.png` | 裁线程面板 | 会话操作收纳 |
| S7 | Zulip · 话题列表与未读 | https://zulip.com/help/introduction-to-topics （或公开组织） | 1280×800 | 打开含未读的 topic 列表 | `assets/competitors/zulip-topic-list-unread-1280.png` | 裁 topic 列表区域 | 未读与定位 |

### 4.3 无法抓取时的替代取证

- 若微信客户端需要登录/扫码，不得尝试绕过；改用官方公开页面或公开报道截图，并在记录中注明「来源类型：媒体/第三方」与访问日期。
- 涉及个人头像与群名必须在保存前马赛克或裁掉，不能把真实聊天内容入库。

## 5. 内部现状截图引用

本仓库已有历史截图资产 `docs/screenshots/desktop-group-chat.png`（README 引用，为当前桌面群聊演示截图，不是本轮竞品截图）。本轮纯文档交付未重新截取当前界面，PRD 中的现状判断均以源码行为为依据，视觉面积对比（顶部行高、占用控件数）**待实现前后实测**。
