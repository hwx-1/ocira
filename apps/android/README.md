# Ocira Android

本目录独立维护 [Expo Router 入口](app)、[文档读取](src/media)、[推送与通知渠道](src/notifications)、[原生模块](modules) 和 [配置插件](plugins)。页面、状态与网关协议来自[共享层](../../packages/mobile-shared/README.md)。包名为 `com.ocira.android`，深链接为 `ocira://`。早期用占位包名 `com.ocira.ios` 安装的 Android 开发包不会被原位覆盖，需要在新包重新登录和配对。

## 构建

使用 Node.js 24，从仓库根目录准备 Android 与共享层依赖。Android Studio 安装对应的 SDK，设置 `ANDROID_HOME`。当前锁定的 Expo 58 / RN 0.88 使用 JDK 17 工具链、Android SDK Platform 37.0、Build Tools 37.0.0、Platform Tools、NDK 27.1.12297006 与 CMake 3.22.1。Gradle 版本由 Expo 生成的 Wrapper 固定。不要用 Expo Go 验收语音、推送等原生能力。

```sh
pnpm android:setup
cd apps/android
npm run typecheck
npm test
npm run android:verify
npm run android:export
npm run android:device
```

- `android:verify` 用 Expo 生成或增量同步 **android/**，再检查真实原生 manifest、资源与包名。该目录不入库；请在插件或 app 配置中维护变更，避免手改生成文件。切换 Firebase 配置后，先保留手工变更，再在干净工作区重新生成；启用原生同步的命令可能会重建 android/。该步骤不生成 APK。
- `android:export` 检查整个 Metro / Hermes 生产包，输出到 `dist/android`，源映射仅供本地调试。这是 JS 与资源检查，不是安装包。
- `npm run android` 启动模拟器，`android:device` 选择已连接的设备。开发客户端需要 Metro。仅编译开发 APK 可以在验证后执行 `cd android && ./gradlew :app:assembleDebug`，输出为 `app/build/outputs/apk/debug/app-debug.apk`。
- 需要脱离开发服务器测试时，在配置好项目权限与签名的环境中，从 `apps/android` 执行 `eas build -p android --profile preview` 生成内测 APK；商店 AAB 使用 `--profile production`。不要将模板调试签名用于正式发布。无需运行 iOS 构建。

## 通知与权限

默认无需 Firebase 即可构建。桌面仍在线、手机 App 退到后台且连接未断时，审批和任务状态可以走本地通知。Android 13+ 先创建“任务与审批”渠道，再由用户在设置页主动申请通知权限。不配置离线推送不会阻断登录、扫码或聊天。系统可随时挂起后台连接，本地通知不等于离线推送。

离线通知需要为 `com.ocira.android` 配置 Firebase Android 应用、在同一个 EAS 项目配置 FCM v1 发送凭证，并在构建时设置 `OCIRA_ANDROID_GOOGLE_SERVICES` 指向客户端 `google-services.json`（绝对路径或 EAS 文件环境变量）。不要把服务账号私钥作为客户端文件；两类文件都不要提交。重新生成原生项目并重新构建。仅改 JS 不能启用 FCM。真机需要能使用 Google Play 服务；没有服务时保留在线通知。

相册使用系统选择器，只读取用户选中的图片；不会申请全库访问。旧版 Android 9 及以前使用系统相机拍照时，依赖库可能另申请写存储权限。相机、麦克风非安装硬件要求；拒绝权限仍可粘贴配对链接、用文字输入。连续语音和自动标点由 Android 13+ 的系统识别服务提供，旧版本按单次语音识别。发布构建使用 HTTPS 网关。

## 设备回归

1. 亮色、深色、系统跟随与大字体；冷启动、恢复会话、欢迎动画跳过、切后台续播与减少动态效果。
2. 邮箱验证码、浏览器授权成功和取消、切换网关、退出重登；相机拒绝后粘贴配对链接，拒绝跨网关二维码。
3. 软键盘与手势/三键返回，关闭抽屉后恢复原对话；图片单选、多选、拍照、文档、语音输入与取消；切换对话、历史、记忆、流式输出与重连。
4. 检查项目分组与时间、云/本地任务、审批、计划、排队追问、差异与撤销，连接真实桌面测试终端与远控。
5. Android 13+ 拒绝再开启通知、后台在线通知、点击冷启动后进入指定任务；配好 FCM 后再验证 App 进程不在时的离线推送。设备强制停止不等同于普通后台进程回收。

## 文件选择、系统通知与回归测试

- 使用系统文件选择器的单次授权读取文档，不持久化 URI 权限、不申请全盘访问。仅 Android 使用本地 Expo 模块 `ocira-documents`，在 IO 线程流式处理选中的文件，不在 UI 线程复制整份文件到缓存。单次最多 4 个，每个最多 10 MiB；即使云盘不提供大小也按实际字节执行限制。UTF-8 文本与源码最多保留前 32,000 个 UTF-16 码元，截断时不拆开代理对。PDF、Office 等二进制附件仍只发送名称与元信息，不会在手机上解析正文。不可读文件、超限及混合选择失败需要重新选择，本次不会静默漏传。
- Android 8+ 在权限之外单独检查「任务与审批」渠道。渠道被关闭时，从设置页直达该渠道；系统不支持时退回应用设置。返回应用会重读开关。FCM 获取凭证等待超过 8 秒会回到在线提醒状态。
- `npm run android:verify` 同时检查 Android 注册了本地模块。构建后可以在 `android/` 中执行 `./gradlew :ocira-documents:testReleaseUnitTest`，覆盖非随机读、大小未知、超限、读取失败、UTF-8 和代理对截断。真实云盘授权与厂商系统设置跳转仍应在真机验证。
