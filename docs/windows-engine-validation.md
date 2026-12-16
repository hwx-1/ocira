# Windows 引擎回归与本地插件

## 可见行为

- 目录列表与代码检索用 `/` 分隔相对路径，包括嵌套目录、Git 和普通目录。打开文件时仍按系统路径解析并核对真实位置。
- 旧版专家包和新版声明式插件共用 ZIP 读取代码，无需另装 `zip` 或 `unzip`。支持中文文件名和单层外包装目录。单包最多 50 MiB、10,000 个条目，解压后合计最多 200 MiB。请先解密加密包，移除链接、特殊文件和在 Windows 上无效的路径。大小写或 Unicode 规范化后重名的条目也会被拒绝。
- 新版 ZIP 安装先在受管目录所在卷解压、核对清单、计算摘要并写好安装记录。替换失败时尝试恢复旧目录。如果恢复也失败，错误信息会指出保留旧版本的位置。用户自行选择的文件夹仍只登记原目录。
- 迁移前备份仍使用 SQLite 快照。写入同名备份会停止，保留原有快照。Windows 通过系统的 `whoami.exe` 和 `icacls.exe` 获取当前账户并收紧文件权限，历史同步在专用暂存目录写好后再替换原文件。若文件系统不支持访问控制，检查错误日志并改用支持访问控制的本地目录。非 Windows 主机保留文件 `0600`、目录 `0700` 的检查。

## 开发机验证

在仓库根目录使用 Node 22、pnpm 9 和 Git，按锁文件安装依赖。以下命令在 PowerShell 中运行。

```powershell
pnpm install --frozen-lockfile
pnpm --filter @myagent/protocol-sdk build
pnpm --filter @myagent/daemon run typecheck
pnpm --filter @myagent/daemon run test --maxWorkers=2
```

测试在临时目录创建 Git 仓库、SQLite 数据库和模拟模型服务。Windows 上的目录联接用来覆盖真实路径检查，文件权限由独立的 .NET 接口读取。外部 CLI 使用测试专用脚本。Windows 在测试守护进程内为这几个脚本指定 Node 解释器。不会修改开发者模式、全局 Git 配置或线上账号。

验证 Windows x64 单文件引擎还需要 Bun 1.3.14 或更高版本。以下命令编译本机引擎并通过桌面端使用的标准输入输出协议验证安装确认、中文内容、失败更新和旧版专家包。

```powershell
pnpm --dir apps/desktop run build:sidecar --target x86_64-pc-windows-msvc
node scripts/diagnostics/stdio-plugin-zip.mjs apps/desktop/src-tauri/binaries/agent-daemon-x86_64-pc-windows-msvc.exe
```

该测试只在临时用户目录操作，不注册线上 Webhook。Bot 交付和复核流程见[任务完成说明](task-completion.md)。
