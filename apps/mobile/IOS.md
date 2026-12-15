# Ocira iOS 构建与验证

从仓库根目录进入 `apps/mobile`，不要使用根目录的 pnpm workspace 安装移动端依赖。使用 Node.js 24：

```sh
npm ci
npm run typecheck
npm test
npx expo export --platform ios
```

模拟器需要 macOS、Xcode 和 CocoaPods：运行 `npm run ios`。在已配置 Apple 签名的设备上可运行 `npm run ios:device`。默认不要求 APNs，仍可使用本地通知。若分发包需要离线 Expo Push，请在构建环境中设置 `OCIRA_IOS_APNS=1`，并配置与项目、Bundle ID 和签名匹配的 APNs 凭证后重新构建。只改运行时环境变量不能补上旧安装包的原生权限。

真机验收：取消第三方登录后能立即返回登录页；换到另一网关后重新选登录方式；来回切换两条对话并确认历史隔离；正常扫码、拒绝不匹配网关；冷启动点通知后登录，再检查是否跳到对应任务或审批列表。脚本检查不能替代这些真机验证。
