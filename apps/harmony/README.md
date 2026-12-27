# Ocira · HarmonyOS NEXT

这是独立的 **HarmonyOS Stage / HAP** 工程，包名 `com.ocira.harmony`，最低 API 18（HarmonyOS 5.1）。不用 APK、兼容层或远程托管页面。界面不是逐屏重写的 ArkUI：应用将 [共享页面](../../packages/mobile-shared/app)、状态、鉴权、加密和组件在构建时打包进 HAP，ArkWeb 在本地渲染，系统能力由 ArkTS 执行。

为何不用直接替换 RN 的方式：当前 [Expo SDK 58](https://docs.expo.dev/versions/v58.0.0/) 使用 RN 0.88，而 [RNOH](https://www.npmjs.com/package/@react-native-oh/react-native-harmony) 与原生依赖需要逐版本适配，不能假设 iOS 的 Expo 相机、SecureStore、语音和路由原生实现可直接运行在 NEXT。这里的适配层让三个客户端继续使用相同的业务源码，并把平台差异留在独立目录。

## 构建与安装

1. 使用 Node 24 和 npm，先从仓库根目录准备离线资源。只构建 NEXT 界面时无需预装 iOS 开发环境，无需启动 Metro：
   ```sh
   cd apps/harmony/web
   npm ci
   npm test
   cd ..
   ```
   每次修改共享页面、样式、运行时或推送选项后重新运行 `npm --prefix web run build`。生成的 `entry/src/main/resources/rawfile/web/{index.html,app.js,app.css}` 不入库；没有资源时构建会显式失败。
2. 用 DevEco Studio 打开 **apps/harmony**（不是 `web` 或 `entry`），准备 HarmonyOS 6.0.1 SDK（编译 API 21，兼容 API 18）、运行 Sync。DevEco 的 SDK 必须包含 Huawei 的 Scan Kit、Core Speech Kit、Share Kit、Remote Communication Kit 和 Push Kit，只有开源 OpenHarmony 声明不够。
3. 使用 DevEco Studio 的 Build Hap(s)，或在已将 DevEco 命令行工具配置到 PATH 的环境执行：
   ```sh
   ohpm install
   hvigorw --mode module -p module=entry@default -p product=default -p buildMode=release clean assembleHap --no-daemon
   ```
   产物在 `entry/build/default/outputs/default/`。未配置签名时只生成未签名 HAP。真机运行前在 **Project Structure → Signing Configs** 用自己的开发身份、匹配包名的证书和 Profile 签名，不要把口令、签名配置或证书提交到 Git。
4. 开发调试可直接在 DevEco 选择真机 Run；也可用 `hdc install -r <已签名的.hap>`，再执行 `hdc shell aa start -a EntryAbility -b com.ocira.harmony`。

## 构建验证记录

已在 Linux 命令行工具环境使用 ohpm 6.0.1、Hvigor 6.21.1、HarmonyOS SDK 6.0.1.112（编译 API 21，最低和目标均 API 18）通过 debug 构建和两次独立的 release `clean assembleHap`（默认版与 `OCIRA_HARMONY_PUSH=1` 版）。检查了 release 包中编译后的 ArkTS 字节码、三个离线资源与本次构建输入一致，包内不含源映射、签名文件或私钥。两种均为 **未签名 HAP**；尚未完成真机安装、华为服务注册或端到端验收。

## 平台边界

- 状态栏和导航栏跟随应用配色；输入法弹起时隐藏底栏，系统已缩小窗口时不二次抬高面板。终端从任务详情进入后，返回会恢复原任务；重复点同一详情不叠开。终端、差异和代码块使用带中文回退的等宽字体。
- [原生入口](entry/src/main/ets/pages/Index.ets) 只将保留域名 `https://ocira.invalid/web/` 的三个固定路径映射到应用内资源，用于同源 CSP；没有服务器、外部脚本或 APK 依赖。参考华为 [ArkWeb 加载本地页面](https://developer.huawei.com/consumer/en/doc/HarmonyOS-Guides/web-page-loading/) 的资源映射机制。系统浏览器单独承载 OAuth；外部文档和子框架不得获得 JS 代理。页面不启用文件访问和 DOM 存储。
- [ArkTS 桥](entry/src/main/ets/bridge) 只暴露两种传输方法，按请求 ID 匹配结果。代理大消息分片，收发均限制任意脚本执行；网络地址、回调数据与平台错误不作为可执行代码或日志输出。只允许白名单内的 `ocira://` 纯导航，不处理传入命令。
- 网关默认为 `https://relay.hwxzi.top`，自托管须使用 HTTPS/WSS 和可信证书。原生 RCP 只允许当前网关及移动端已用路径，不跟随重定向。流式聊天通过收到 `text/event-stream` 响应头提前启动；API 18 此时没有独立状态码回调，因此只对聊天流按 200 开始，并在请求完成时复核。JSON 及错误响应保留真实状态。WSS 经网关和协议校验后由 ArkWeb 建连，不绕过 TLS；远控配对与加密复用移动端协议。
- 偏好存入 Preferences。会话、配对索引和密钥用每条独立随机 IV 的 AES-256-GCM 加密，封装密钥由 Asset Store 保管，绑定存储键名及登录网关；无明文降级。
- [Scan Kit](https://developer.huawei.com/consumer/en/doc/harmonyos-references/scan-scanbarcode-api/) 扫码或从相册识别；配对粘贴通过系统安全粘贴按钮。图片使用系统图库或拍照，纠正方向、缩放后转 JPEG；系统文档选择器只读取用户选中的文件。单条上限沿用移动端：4 张图片、每张 8 MiB；4 个文件、每个 10 MiB。文本/代码按共享端截断为前 32,000 字符，只桥接最多 96,008 字节的 UTF-8 预览；二进制文档只读文件名、大小和类型，**不解析 Office 或 PDF 正文**。不申请全盘、全相册、常驻剪贴板权限。
- [Core Speech Kit](https://developer.huawei.com/consumer/en/doc/harmonyos-references/hms-ai-speechrecognizer/) 使用系统离线中文识别；设备需有中文语音资源，单次听写不超过 60 秒。语音活动指示反映检测到的说话起止，不是实时分贝值。切后台时结束听写。
- 本地通知依赖用户授权及仍存活的在线连接。进程结束后的离线通知需另行启用。

## 可选：鸿蒙离线推送

[推送适配](web/src/notifications/push-platform.ts) 处理 Push Kit 令牌，[通知桥](web/src/notifications/adapter.ts) 处理系统通知和点击。

1. 在 AppGallery Connect 为匹配包名和签名的应用[开通 Push Kit](https://developer.huawei.com/consumer/en/doc/harmonyos-guides-V14/push-config-setting-V14/)，按实际用途申请[工作提醒（WORK）分类权限](https://developer.huawei.com/consumer/en/doc/harmonyos-guides/push-apply-right/)。在 `apps/harmony` 执行 `OCIRA_HARMONY_PUSH=1 npm --prefix web run build`，再构建并签名 HAP。默认构建只支持本地通知。
2. 从华为 API Console 为同一项目创建仅供推送使用的[服务账号密钥](https://developer.huawei.com/consumer/en/doc/HarmonyOS-Guides/push-jwt-token/)。JSON 文件放在仓库外，仅允许运行桌面宿主的账号读取（macOS/Linux 建议 `chmod 600`）。**不要把私钥放进 HAP、前端环境变量、分发包或 Git。**
3. 为实际启动桌面宿主的进程设置以下两个环境变量，重启宿主。只在终端导出变量不会影响已启动的桌面应用。
   - `OCIRA_HARMONY_PUSH_PROJECT_ID`：AppGallery Connect 数字项目 ID（非应用 ID），须与密钥文件的 `project_id` 一致。
   - `OCIRA_HARMONY_PUSH_SERVICE_ACCOUNT`：上述本地 JSON 文件的绝对路径，**不是** JSON 内容。
4. 手机授权通知后以端到端加密 v2 重新连接。宿主只在本地凭据可用时声明 `notifications.harmony-push.v1`；手机仅在此时注册华为设备 Token，不交给 Expo。手机在线时不重复推送。离线时由仍在运行的宿主通过 [Push Kit v3](https://developer.huawei.com/consumer/en/doc/HarmonyOS-Guides/push-send-alert/) 发送任务结束、待审批及待审计划的通用提示，点击仅定位原任务，不会自动批准。系统服务、授权或注册不可用时仍可使用在线通知。
5. 验收时先确认桌面配对和通知注册成功，再结束手机进程，分别触发任务结束、待审批及待审计划，在真机上确认送达和点击导航。仅通过本地签名、注册或模拟推送测试，不代表华为已接受消息或设备已收到。

## 回归

- `npm --prefix web test`：构建离线资源，使用真实 ArkTS 桥和客户端适配器、模拟 Kit 边界测试消息分片、存储安全、通知点击、权限相关错误、媒体、网络流与取消等。
- `CHROMIUM_PATH=/path/to/chromium npm --prefix web run test:browser`：本地 Chromium 页面交互，使用模拟桥和测试数据，不接入真实账号。完整类型检查可从仓库根目录运行 `pnpm harmony:setup` 与 `pnpm harmony:typecheck`，只需本端和共享层的开发依赖。
- [逐页核验清单](../../docs/mobile-parity.md) 汇总了功能映射和真机测试步骤。Node/浏览器测试、HAP 编译、签名安装和真机端到端验证是不同结果，不能相互替代。请特别验证安全区、键盘、系统返回、冷启动通知、离线语音包、相册与扫码权限、证书校验、后台/重连和真实桌面的配对及终端输入。
