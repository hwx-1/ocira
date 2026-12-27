# Ocira 移动端共享代码

三个应用分别维护入口、系统权限、推送、构建配置和平台实现。共享层只存放需要复用的代码与测试，不直接导入任何应用。

| 开发目标 | 去哪里改 | 在仓库根目录准备依赖 |
| --- | --- | --- |
| [iOS](../../apps/ios/README.md) | `apps/ios/app`、`apps/ios/src`、`app.json`、`app.config.js` | `pnpm ios:setup` |
| [Android](../../apps/android/README.md) | `apps/android/app`、`apps/android/src`、`modules`、`plugins` | `pnpm android:setup` |
| [HarmonyOS NEXT](../../apps/harmony/README.md) | `apps/harmony/entry` 的 ArkTS 和 `apps/harmony/web` 的 ArkWeb 适配 | `pnpm harmony:setup` |
| 共用页面与状态 | [app](app)、[src/state](src/state)、[src/lib](src/lib) | `npm --prefix packages/mobile-shared ci` |

使用 Node.js 24。每条平台安装命令只安装该平台和共享层的 npm 锁文件。共享层的 Expo 和 React Native 开发依赖供类型检查和单测使用，打包时各端解析自己的依赖。修改共享依赖时同步检查各应用的版本和锁文件。

## 按功能找代码

组件和逻辑按功能存放，对应单测放在同一目录的 `__tests__` 下。

| 目录 | 内容 |
| --- | --- |
| [account](src/account) · [welcome](src/welcome) | 登录、账号设置、外观选择、欢迎转场 |
| [chat](src/chat) · [groups](src/groups) | 对话首页、历史、消息队列、群成员与提及 |
| [tasks](src/tasks) | 任务列表、审批、进度、变更与验收 |
| [media](src/media) | 图片、文档、语音输入与权限提示 |
| [notifications](src/notifications) | 权限、推送注册和通知跳转 |
| [remote](src/remote) | 配对、端到端加密、远程请求、设备快照 |
| [network](src/network) · [state](src/state) | 云网关、流式响应、会话和远程状态 |
| [components](src/components) · [navigation](src/navigation) · [theme](src/theme) | 跨页面组件、导航、键盘适配和主题 |
| [lib](src/lib) | 通用类型、存储、格式化和字节工具 |

## 页面与平台实现

- [app](app) 保留页面路径和布局。iOS、Android 的 Expo Router 入口按同名路径转出共享页面。鸿蒙在 [main.tsx](../../apps/harmony/web/src/main.tsx) 和 [router.tsx](../../apps/harmony/web/src/router.tsx) 显式注册页面。新增公共路由时一起更新这三处和[逐页清单](../../docs/mobile-parity.md)。
- 原生应用的 `@/...` 优先匹配本平台 `src`，再查共享 `src`。例如 `@/media/picked-document` 在 Android 进入本地 Kotlin 模块，其他端使用共享预览。需要明确引用共享页面或类型时使用 `@shared/...`。
- 鸿蒙在 [build.mjs](../../apps/harmony/web/build.mjs) 中将原生 API 映射到 ArkWeb 适配器。新增鸿蒙专用模块时同步检查 `tsconfig.json` 和打包别名。
- [push.ts](src/notifications/push.ts) 负责权限和通知流程。三个平台分别提供 `src/notifications/push-platform.ts`，遵循 [PushPlatform](src/notifications/push-platform.d.ts)。[PAIRING.md](PAIRING.md) 说明账号与设备的配对边界。

## 验证

在本目录执行 `npm test` 和 `npm run typecheck` 检查共享代码。在根目录运行 `pnpm mobile:setup`、`pnpm mobile:typecheck`、`pnpm mobile:test` 检查全部平台。运行 [构建产物比对](../../docs/mobile-parity.md#如何复核) 可验证路由、平台实现和资源是否实际进入应用。
