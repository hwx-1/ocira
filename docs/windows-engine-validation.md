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

## 安装包验收（Windows x64）

在 GitHub Actions 的 **Verify Desktop Build** 手动选择待测分支即可，不用打版本标签。Windows 步骤只允许在 GitHub 托管的一次性 Windows 虚拟机里运行，不能在个人或自托管电脑上执行，因为正式 NSIS 安装器会改动系统级注册表。**Build & Release Desktop** 对上传到发布草稿的同一份构建产物也执行验收；失败阻止后续自动发布，不会把普通编译成功当作安装通过。

1. 以带空格和中文的临时路径静默安装，验证桌面主程序、卸载程序、安装后引擎与编译产物的 SHA-256。
2. 启动安装目录的真实引擎，在独立数据目录内限时 25 秒等待 JSON-RPC `system.ping` 返回 `status: alive`。检查锁和 PID，确认第二实例以 `ENGINE_LOCKED` 拒绝启动且原实例仍能回复（无法读写锁的 `ENGINE_LOCK_UNAVAILABLE` 不算通过），关闭标准输入后检查锁释放并在原目录重启。
3. 启动安装好的桌面应用，检查主窗口有响应、子进程来自安装目录且锁与就绪 PID 一致。只结束这个经过核验的子进程，要求同一宿主 40 秒内重建不同 PID 的引擎，连续稳定至少 3 秒。此步骤只观察窗口和子进程是否存活，不验证宿主内部的 RPC 握手、WebView 登录或发送对话。上一步的握手是由独立测试进程直接完成的。
4. 结束测试宿主并静默卸载。无须账号、模型密钥、Webhook 或真实项目；不上传测试目录。日志按安装、冷启动、占锁、退出、重启、宿主恢复、卸载区分，包含耗时、退出码或错误类别，不转储原始引擎日志。

跨平台可先测试诊断脚本，包括超时、错误响应、异常退出与残留锁：

```sh
node --test scripts/diagnostics/stdio-engine-smoke.test.mjs
```

需继续在真实 Windows 10/11 设备上抽查普通用户权限、首次安装提示、旧版覆盖升级、默认安全软件拦截与长会话稳定性。不要为通过测试关闭安全防护。虚拟机检查不替代这些验证。

## 启动与备份故障排查

在桌面离线页先看标题，再打开「查看引擎日志」。出现「备份未完成，迁移已停止」时，检查当前账号对本地数据目录的权限、磁盘空间和文件系统支持，排除故障后再点「重试连接」。不要删除旧库、快照或其他进程的锁，不要关闭安全软件。只有通过握手后意外退出的引擎才自动重启，最多连续 5 次；稳定运行 15 秒后重置。备份失败、初始化失败、锁冲突和原因不明的启动退出均停下等待手动处理。

引擎先取得本数据目录的锁，再加载 SQLite。首次迁移在切换 WAL 和写入新结构之前完成备份。时间戳冲突保留旧目录，不覆盖快照。半成品仅在本次创建的目录身份仍一致时清理；清理本身失败则另记一条，不覆盖第一次错误。收紧设置原件的访问权限不会改写文件内容。重试前需要保留原有数据和诊断，不要用空库替换。

| 阶段 | 说明 |
| --- | --- |
| `host.spawn`、`startup.config`、`startup.database` | 宿主创建进程、读取配置、加载数据库 |
| `backup.directory_create`、`backup.directory`、`backup.identity` | 创建本次快照目录、保护目录、首次查询 Windows 身份 |
| `backup.snapshot`、`backup.database` | 校验旧库、生成一致性快照、保护数据库副本 |
| `backup.settings_check`、`backup.settings_source`、`backup.settings_write`、`backup.settings_copy` | 检查原设置、保护原件、复制、保护副本 |
| `backup.manifest_write`、`backup.manifest`、`backup.cleanup` | 写入清单、保护清单、失败后清理 |
| `startup.runtime`、`startup.recovery`、`startup.ready`、`host.ping` | 加载执行模块、恢复任务、接通传输、宿主核对真实就绪响应 |

每一阶段有 `begin` 和 `ok` 或 `failed`。若最后一条只有 `begin`，说明未取得结束回执，不能据此断定超时。定位失败时优先看第一条 `failed`，而不是上层的 `aborted`。阶段与工具分开显示，便于区分检查文件类型和真正执行授权命令。Windows 命令上限 **10 秒**，隔离测试等待健康状态默认 **20 秒**，桌面握手上限 **25 秒**，三者互不替代。

| 分类 | 含义 |
| --- | --- |
| `spawn` / `invalid` | 命令没有正常启动 / 身份查询结果格式无效 |
| `timeout` | 系统明确返回超时；不会根据耗时或信号猜测 |
| `nonzero` | 记录命令的数字 `exitStatus`，不把退出码当成权限错误 |
| `system` / `unknown` | 只保留已知系统类别，如 `access_denied`、`exists`、`no_space`；不能确定时保留未知 |
| `aborted` | 内部阶段已经失败，当前阶段随之停止 |

例如在测试里为设置副本注入 `ETIMEDOUT`，会看到类似 `stage=backup.settings_copy tool=icacls phase=failed elapsedMs=0 category=timeout system=timeout` 的记录。此处 0 为模拟耗时，不代表真实系统延迟，也不能据此倒推出旧版偶发故障的原因。宿主仅转发白名单字段，未知标准错误文本、完整路径、账号、SID、命令参数及设置内容均不进入离线日志。握手前的进程退出码 73 表示备份失败，78 表示初始化失败，和工具退出状态是两个字段。

### 隔离复测

```powershell
pnpm --dir packages/agent-daemon exec vitest run --maxWorkers=1 src/plugin-registry/backup-diagnostic.test.ts src/plugin-registry/backup.test.ts src/plugin-registry/migration-recovery.test.ts src/system/startup-recovery.test.ts src/transport/engine-lock-stdio.test.ts src/transport/antigravity-bot.test.ts src/transport/settlement.test.ts
pnpm --dir apps/desktop exec vitest run src/lib/engine-diagnostic.test.ts src/components/ConnectingScreen.test.tsx
node --test scripts/diagnostics/stdio-engine-smoke.test.mjs
node scripts/diagnostics/stdio-engine-smoke.mjs apps/desktop/src-tauri/binaries/agent-daemon-x86_64-pc-windows-msvc.exe
```

1. 第一组使用全新子进程模拟身份、目录、数据库副本、设置原件、设置副本、清单六处命令失败。每次校验原文件摘要、旧快照逐文件摘要、半成品清理和同一时间戳重试；重试使用本机真权限处理，再独立核对 7 个文件和 2 个目录。另用真实入口验证备份根目录受阻时没有修改原有表与回滚日志模式。
2. 第二组验证故障文案、快速重复点击、过期回调和原生状态快照。Rust 的 `engine_startup` 单元测试独立校验脱敏投影与重试条件。
3. 最后一条命令运行实际单文件引擎。先测正常启动、占锁、退出与重启，再在一次性目录中用普通文件占住备份目录位置。确认报错阶段、退出码、锁释放和设置不变后，仅移除本次创建的障碍文件，在原目录重试并核对设置副本与清单。现有 Windows 安装器验收也调用此脚本。模拟故障或跨平台编译不能替代 Windows 安装包实机验证。
