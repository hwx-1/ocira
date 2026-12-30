# 桌面插件、任务规划与云会话验收

## 边界

- 受管安装入口是 `pluginV2.resolve` 和 `pluginV2.install`。`packages/protocol-sdk/src/npm-import.ts` 只从包名、`npx`、`npm exec` 或单个 stdio 配置提取包规格和传输选项。宿主不执行粘贴的命令。存在环境变量、凭据、其他参数或多个服务时，请拆分配置并使用与权限模型相符的接入方式。
- `plugin-registry/package-tar.ts` 在内存中校验 GitHub 和 npm 归档，限制解压总量、文件数量和单文件大小。仅将所选目录的普通文件写入暂存区。`package-identity.ts` 统一识别文件夹、ZIP 和 GitHub 包。独立 `SKILL.md` 以声明式技能安装，不能借同目录的 `package.json` 启动进程。启用、读正文和构建模型上下文时校验已安装内容。
- `plugin-registry/npm-tree.ts` 负责同源下载、强摘要、归档检查和写入预算。`npm-layout.ts` 按 Node 查找路径计算实际依赖关系。遇到可解的 peer 约束时，先重新计算整个依赖闭包，再写入已校验的文件。脚本、任意来源依赖、符号链接和自带的 `node_modules` 均不能进入受管依赖树。原生扩展、可选依赖和需要安装脚本的包没有通用运行保证。
- `plugin-registry/managed-origin.ts` 把受管来源与清单版本分开。宿主从下载或导入结果生成 `source.origin`，保存至安装记录、登记和审计，并参与授权指纹计算。GitHub 以仓库加完整子路径定位目录，分支和提交只参与版本复核。没有声明版本的技能显示 Git 引用。旧目录只有在安装记录指向同一来源时才能复用，升级后重新授权。无法核实的目录不自动覆盖。需要切换同名 npm 包的仓库时，先核实并移除旧安装。
- `plugin-registry/permission-transitions.ts` 负责授权范围、版本复核与逐项审计。启用、授权、删除受管文件时提交最近一次复核的 `fingerprint`。信任多个项目来源时，传入逐项选择的 `pluginIds` 和按 ID 绑定的 `fingerprints`。单项仍可用 `fingerprint`。缺失或过期时，先重新预览并由用户确认。停用和工作区撤信可在包损坏时执行。工作区撤信清除项目来源授权，保留明确拒绝。旧版本的聚合审计不回填猜测的决策。
- 授权绑定用户确认过的入口、参数及内容指纹。`plugin-runtime/isolation.ts` 限制子进程读取范围，插件无法继承宿主代理、工作区或用户配置。macOS 只额外允许读取进程独占的空工作目录，无权列举其父目录或写入。操作系统隔离不可用时启动失败。
- `mcp/protocol.ts` 集中处理版本、工具声明及结构化结果。`mcp/execution-pool.ts` 只共享发现目录。审批后为每个任务执行或对话轮次创建专用进程或 HTTP 会话，校验启动配置与工具定义。同一个执行内可以连续使用有状态工具。结束时释放连接，撤权时连同发现服务一起停止。独立连接只能隔离宿主侧传输，远程服务自身的存储仍由对方管理。工具发现只能证明协议协商和目录读取成功。需要访问浏览器、外部网络、宿主文件或凭据的功能没有因此获得授权。
- `orchestrator/workflow/plan-contract.ts` 分离规划指令与执行要求。`model-pool/gateway/structured-generation.ts` 只对有明确契约、尚未执行工具的 SDK 规划输出纠正一次。拒绝授权、取消和已执行步骤均不进入结构纠正。诊断只记录受限字段路径和错误类别。
- `system/cloud-session.ts` 是桌面续期凭据的持有者。新登录通过 `/v1/auth/me` 核实归属。云会话到期时断开运行中的平台连接，原账号重新认证后可从系统钥匙串恢复。主动退出、切换账号或平台拒绝凭据时仍清理相应授权。界面在重连时读取 `cloud.status`，用账号和会话标识请求 `cloud.history`。`system/history-sync.ts` 只推进云端已确认的游标，按任务实际未撤回行计数。任务事件序号在全库递增，不能用两个序号之差表示队列大小。历史归属损坏时保留文件并暂停同步。先从同一安装的可信备份恢复，再重启核对账号和中继。

## 离线与本机回归

使用仓库支持的 Node 版本并先构建协议包。在仓库根目录运行以下检查。`test:session` 使用临时数据库、回环地址和隔离的引擎目录。只让它访问本机测试中继。

```sh
pnpm --filter @myagent/protocol-sdk build
pnpm audit:skills
pnpm --filter @myagent/protocol-sdk test
pnpm --filter @myagent/daemon test
pnpm --filter @myagent/desktop test
pnpm --filter @myagent/cloud-relay test:session
```

## 正式包回归

macOS 安装后可用下面的命令检查随包引擎。倒数第二个命令从 npm 官方源下载 `verify-mcp-registry.mts` 列出的固定版本，逐一校验入口与摘要。每个包使用独立临时目录。检查初始禁用、未授权启动被拒、授权、工具发现、撤权、拒绝重新启用和卸载。最后一个命令从 `anthropics/skills` 下载固定提交下的 `skills/brand-guidelines`，检查启用前后和停用后的读取权限，并清理安装目录。真实模型验收另在下方执行。

```sh
export OCIRA_TEST_SIDECAR=/Applications/Ocira.app/Contents/MacOS/agent-daemon
node scripts/diagnostics/stdio-plugin-zip.mjs "$OCIRA_TEST_SIDECAR"
pnpm --filter @myagent/cloud-relay test:session
pnpm --filter @myagent/daemon exec node --import tsx scripts/verify-mcp-registry.mts "$OCIRA_TEST_SIDECAR"
pnpm --filter @myagent/daemon exec node --import tsx scripts/verify-github-skill.mts "$OCIRA_TEST_SIDECAR"
```

1. 从「添加插件」安装 `https://github.com/anthropics/skills/tree/719bc4d770751e89b8937629f83a2f87bcdef070/skills/brand-guidelines`，核对完整来源、提交、声明式运行方式与零授权，卸载本次安装。已有同名插件时使用空白测试环境，保留原安装。
2. 在正式桌面设置中预览 `npx -y @modelcontextprotocol/server-sequential-thinking@2.2.2`。核对版本、仓库、摘要、命令与 `dist/index.js`。安装后检查默认禁用，只批准受隔离的 Node 启动。保留原审批策略，若需临时收紧则记录原值并在结束时恢复。
3. 用空白测试项目和默认助手选择 Claude Sonnet 4.6。请求先通过 `bot_mcp_connect` 发现工具，再直接调用 `loaded` 中的函数一次。使用无敏感信息的合成参数。核对 `task.model_selected`、规划节点运行与完成、`dag.plan_created`、实际函数、一次审批、`tool_called` 和任务终态。仅有计划事件无法证明使用了模型规划。
4. 另开新对话，先发现再以 `bot_mcp_call` 调用该页的完整工具名。核对审批中的插件、工具和参数，允许一次。对照插件审计时间和独立消息回执。只凭模型描述不能判定调用成功。对同一测试插件，两条链路各调用一次时 `thoughtHistoryLength` 都应为 1。另开一轮选择拒绝，检查拒绝审计，且没有新增执行进程。
5. 通过桌面同步并回读同一账号的测试记录。比对任务事件序列、任务终态、用户及助手消息，确认积压归零。重启后复查。不要输出令牌或复制会话文件到其他实例。禁止为了检查续期而向生产中继重复提交刷新令牌。
6. 撤销插件启动权，核对进程退出和工具消失。在新的对话中确认无法调用，且没有新增成功审计。最后仅卸载本次安装的测试包，核对登记、文件和临时状态均已移除。
