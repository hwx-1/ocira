# 远控协议 v2：握手式端到端加密 + 快照增量同步 + 事件流 ack/续订 + 能力位与版本校验

## Context

当前「手机远程操作桌面端」链路：配对链接 `#` 片段里放一把静态 AES-256-GCM 对称密钥，之后每帧用随机 IV 加密、经中继转发。问题在于没有会话密钥、没有身份绑定、没有转录绑定，也没有重放/乱序防护；任务列表靠全量 `task.list` 轮询；事件流只有 `seq` 补拉，没有 ack 与续订；没有能力位与最低版本校验，版本错配会静默失败。

参考 Orca 移动端的做法（配对 pin 长期公钥 + 每连接 X25519 握手 + 转录绑定 + HKDF 双向密钥 + 严格递增 counter、列表「快照 + 行增量」、`streamToken/resume/ack`、能力位 + 最低版本），在**不改变移动端形态**（保持现有 Expo RN 原生 App）的前提下，把四项能力落到 protocol-sdk / daemon / relay 与两个客户端（`apps/mobile`、Web 远控页）。

硬约束：端到端密钥只在客户端与宿主之间，中继只转发密文；远控白名单与电脑操控强制审批语义不变；旧客户端与旧配对不能被静默打断；平台厂商密钥不下发。

## 1. 协议设计（packages/protocol-sdk）

新增 `src/remote-e2ee.ts`、`src/remote-sync.ts`，在 `src/index.ts` 导出。

**remote-e2ee.ts（纯 zod + 常量，不含 crypto）**
- `REMOTE_PROTOCOL_VERSION = 2`、`REMOTE_MIN_CLIENT_PROTOCOL_VERSION = 1`
- `REMOTE_CAPABILITIES = ["remote.e2ee.v2", "remote.tasks.snapshot.v1", "remote.events.ack.v1", "remote.stream.resume.v1"]`
- 握手消息（全部 `.strict()`，多一个字段即拒）：
  - `e2ee_hello { type, v:2, clientPublicKeyB64, clientNonceB64, capabilities:{ framing:[2], payloadKinds:["text","binary"] }, clientProtocolVersion, clientAppVersion?, context:{ protocol:"myagent-remote", initiator:"mobile", responder:"desktop", transport:"relay"|"direct", relayHostId? } }`
  - `e2ee_ready { type, v:2, desktopPublicKeyB64, clientNonceB64(回显), desktopNonceB64, selection:{ framing:2, payloadKinds }, hostProtocolVersion, minClientProtocolVersion, capabilities, context }`
  - `e2ee_auth { type, v:2, transcriptHashB64, pairingId }`、`e2ee_authenticated { type, v:2, transcriptHashB64 }`、`e2ee_reject { type, v:2, reason }`
  - `reason ∈ bad-transcript | pin-mismatch | unsupported-capability | client-too-old | server-too-old | legacy-disabled | malformed`
- 转录与密钥调度（三端共用常量）：domain `myagent-remote-e2ee/v2/transcript`；字段按 `uint32BE(len(name)) ‖ name ‖ uint32BE(len(value)) ‖ value` 编码；`transcriptHash = SHA256(transcript)`；`salt = SHA256("myagent-remote-e2ee/v2/salt\0" ‖ clientNonce ‖ desktopNonce)`；`info = "myagent-remote-e2ee/v2/session\0" ‖ transcriptHash`；`HKDF-SHA256(shared, salt, info, 96)` → `mobileToDesktopKey(32) / desktopToMobileKey(32) / sessionId(32)`；`shared = X25519(客户端临时私钥, 配对 pin 的宿主长期公钥)`
- 帧 v2：42 字节头 `sessionId(32) ‖ direction(1) ‖ payloadKind(1) ‖ counter(uint64BE)` 作 AAD；IV(12) = `sessionId[0..2] ‖ version(2) ‖ (direction<<1|payloadKind) ‖ counter(8)`；**双向各自严格递增 counter，open 时必须精确等于 expected，成功才 +1**（无窗口、无乱序、无重放）。传输仍用文本帧 `{"v":2,"f":"<base64(帧字节)>"}`，保持中继现有转发路径，避免 RN 二进制 WebSocket 兼容问题
- 握手字段用标准 base64 + 重新编码比对（拒绝非规范别名）；URL 片段继续用 base64url（现有 `apps/mobile/src/lib/bytes.ts` 的 `fromBase64Url` 会静默丢弃非法字符，v2 需另写严格版）

**remote-sync.ts**
- `TaskListSyncParamsSchema { limit, archived?, afterSnapshotId?, acceptRowDelta? }`、`TaskListSyncResult { snapshotId, unchanged?, rows?, rowHashes?, delta?:{ upserts, removes }, serverTime }`；行哈希 = `sha256(canonicalJson(row))` 的 base64url 前 22 字符
- `RemoteSubscribeParamsSchema { taskId?, resume?:{ streamToken, lastSeq }, capabilities?, snapshotByteBudget? }`、`RemoteSubscribeResult { streamToken, epoch, resumedFromSeq, headSeq, capabilities }`、`RemoteAckParamsSchema { streamToken, seq, units? }`

**rpc.ts / remote.ts / settings.ts 扩展（全部可选，桌面端 `ConnectionSection.tsx` 与 CLI 不受影响）**
- `RpcRequestSchema.method` 增 `remote.subscribe | remote.ack | remote.unsubscribe`；`DaemonEvent` 增 `remote.rows_changed { scope, snapshotId, changedIds, removedIds }`、`remote.stream_gap { streamToken, fromSeq, toSeq }`
- `REMOTE_ERRORS` 增 `-34008 E2EE_HANDSHAKE_FAILED / -34009 E2EE_VERSION_UNSUPPORTED / -34010 CLIENT_TOO_OLD / -34011 SERVER_TOO_OLD / -34012 E2EE_REPLAY / -34013 SNAPSHOT_EXPIRED / -34014 STREAM_TOKEN_INVALID / -34015 CAPABILITY_UNSUPPORTED`
- `RemoteCreatePairingInputSchema` 增可选 `hostPublicKeyB64 / protocolVersion / capabilities`；`RemoteClaimPairingResult` 增 `hostPublicKeyB64 / protocolVersion / capabilities / minClientProtocolVersion`；`RemotePairResult` 增 `offerVersion: 1|2` 与 `hostPublicKeyB64`；`RemotePairingView` 增 `protocol: 1|2`；`RemoteStatus` 增 `protocolVersion / minClientProtocolVersion / capabilities / e2ee:{ hostPublicKeyFingerprint, latchV2 }`
- `settings.remote` 增 `e2eeV2: z.enum(["off","on","only"]).default("off")`（on = 新配对走 v2、v1 仍可用；only = latch，拒绝 v1）

## 2. 宿主（packages/agent-daemon）

- 新 `src/system/remote-e2ee.ts`：`loadOrCreateHostKey()`（`generateKeyPairSync("x25519")`，raw 32B 落 `~/.myagent/remote-host-key.json` 0600，与 `remote.json` 分离）、`encodeTranscript()`、`deriveSessionKeys()`（`crypto.hkdfSync`）、`sealV2/openV2`（`createCipheriv("aes-256-gcm")` + `setAAD(header)`）、`class HostSession`（`await_hello → await_auth → ready`、send/expected counter）、`decodeCanonicalBase64()`
- 改 `src/system/remote.ts`：`readStore()` 迁移 `schemaVersion: 2`、`StoredPairing` 增 `v: 1|2`（缺省 1）与 `hostPublicKeyB64?`、`RemoteStore` 增 `latchV2`；`pair()` 在 v2 模式下不再生成静态 key，url 片段改为 `#pk=<base64url(宿主长期公钥)>`，并把公钥/协议版本/能力位随 `POST /v1/remote/pairings` 上报，返回 `offerVersion: 2`；`handleControlFrame()` 改为先建 pending 会话（不再直接 `attachClient`）；`handleClientFrame()` 分流 v1（现有 `open()`）/ v2 握手明文 JSON / v2 数据帧（counter 精确匹配，失败即断链并记 `lastError`）；握手严格校验后 `attachClient(client, { trusted: true, remoteAddress: "remote", pairingId })`，10s 超时或任一校验失败发 `e2ee_reject` 并断链；`e2eeV2 === "only"` 或任一 v2 会话 ready 后置 `latchV2`，之后 v1 帧一律拒绝；`status()` 输出新字段；`checkScope()` 白名单不动，`remote.subscribe/ack/unsubscribe` 归入只读方法（ack 只推进游标）
- 新 `src/system/remote-sync.ts`：`hashTaskRow()`、`SnapshotStore`（每 scope LRU 16 条 `{ snapshotId, rows: Map<id, hash> }`，snapshotId = `sha256(scope ‖ rowHashes ‖ count)` 前 16B）、`buildTaskListSync()`：`afterSnapshotId` 命中且一致 → `{ unchanged: true, snapshotId }`；命中有差异 → `delta`；未命中/淘汰 → 全量 `rows + rowHashes`
- 新 `src/system/remote-stream.ts`：`mintStreamToken()`（`base64url(epoch ‖ HMAC-SHA256(hostSecret, pairingId|taskId|epoch))`）、`StreamRegistry`（per pairing 的 `lastAckedSeq` 与 unacked 窗口 2000）、`deliver()`（超窗口改发 `remote.stream_gap` 并暂停实时推送，客户端用 `task.events` 补拉；ack 不裁剪 `pruneTaskEvents`）
- 改 `src/transport/ws-server.ts`：`attachClient` opts 增 `pairingId`；`emit()` 对远控客户端走 `remoteStream.deliver`；`broadcast()` 后 250ms 合并发 `remote.rows_changed`；`task.list` 按 `acceptRowDelta` 返回同步结果（不带标志仍返回数组，桌面/CLI/移动端旧路径不受影响）；新增 `remote.subscribe/ack/unsubscribe` 分支（token 归属校验，否则 `-34014`）

## 3. 中继（apps/cloud-relay，改动最小）

- `migrations/006_remote_protocol.sql`：`remote_pairings` 增可空列 `host_public_key TEXT / protocol_version INTEGER / capabilities TEXT / min_client_protocol_version INTEGER`（只放配对表，避免宿主密钥轮换时还要更新 hosts）
- `src/remote/service.ts`：`createPairing` 接受并校验可选 `hostPublicKeyB64`（32B 规范 base64）、`protocolVersion`、`capabilities`；`claimPairing` 原样回显并带 `minClientProtocolVersion`；`listPairings` 带出 `protocolVersion`
- `src/remote/hub.ts`：转发逻辑不变（已按 `isBinary` 原样转发）；`onConnection` 读取可选 `protocol` 查询参数，>2 直接 `close(4402)`，其余 4401/4000/4001 语义保持

## 4. 两个客户端

- 共用向量：`scripts/remote-e2ee-vectors.mjs` 生成固定测试向量（转录、密钥调度、帧 seal/open），三端跑同一份保证字节一致
- `apps/mobile`：新 `src/lib/e2ee.ts`（X25519 + HKDF + 转录 + 帧 v2 + 严格 base64，用 `@noble/curves` + `@noble/hashes` + 现有 `@noble/ciphers`）；`crypto.ts` 保留 v1；`remote-client.ts` 增握手状态机（`connecting → handshaking → ready`，10s 超时，按 `e2ee_reject.reason` 决定回落 v1 或 failed；**每次 WS 重连重新握手并重置 counter**；`acceptReady` 必须校验 `desktopPublicKeyB64` 等于 pin）；`pairings.ts` 记录增 `v / hostPublicKeyB64 / lastStreamToken / lastSeq`，缺 `v` 视为 1（保留旧 key，**不自动升级**，UI 提示重新配对）；`src/state/remote.tsx` 改增量合并（每 scope 一次 `task.list { acceptRowDelta, afterSnapshotId }`，`unchanged` 跳过 setState，`delta` 合并进 `Map`，快照失效清 `afterSnapshotId` 全量重拉；`remote.rows_changed` 300ms 去抖 + 30s 兜底轮询；连接后 `remote.subscribe { resume }`，每 20 条或 2s `remote.ack`；收到 `remote.stream_gap` 用 `task.events { sinceSeq }` 补拉，与现有 seq 去重共存）
- `apps/web`：同样改造 `src/lib/remote-client.ts`（WebCrypto 只保留 AES-GCM + AAD，X25519/HKDF 用 noble ESM，避免浏览器 X25519 覆盖不稳）与 `src/app/remote/page.tsx`（解析 `#pk=`，v1 记录标「需重新配对」）
- UI 新状态：协议徽标（v1/v2）、握手进行中、版本不兼容阻断（`client-too-old` / `server-too-old`）、快照漂移重同步提示

## 5. 分阶段（每阶段可独立验证与回滚）

- **P0 契约与中继**：protocol-sdk 新类型 + 006 迁移 + `status()` 扩展。产出：全量 typecheck、relay 冒烟通过、旧客户端配对/连接零影响
- **P1 加密 v2（原子）**：daemon 握手/帧 + web + mobile v2，默认 `e2eeV2: "off"`，开关打开前 `pair()` 仍发 v1。产出：回环脚本 v2 握手成功，pin 不符 / 多字段 / nonce 未回显 / 重放 / 篡改转录全部被拒
- **P2 快照 + 行增量**（能力位 `remote.tasks.snapshot.v1`，客户端无能力位回落全量轮询）
- **P3 ack/续订 + 能力位与最低协议版本强校验 + UI 状态**
- **P4 打开 `e2eeV2: "only"`（latch）+ v1 弃用提示**：必须与 P1 分两次发布，避免打断存量 v1 设备

## 6. 验证

- 单测：protocol-sdk 需新增 vitest（当前只有 `build`/`typecheck`），加 `src/__tests__/remote-e2ee.test.ts`（转录规范化、密钥调度向量、counter 精确匹配与重放拒绝、exact key set 与非规范 base64 拒绝）与 `remote-sync.test.ts`（行哈希稳定性、delta 正确性、快照淘汰回落）；`apps/mobile` 用 `node --test` 跑同一向量（不在 pnpm workspace，需 `npx`）
- 端到端联调 `scripts/remote-e2ee-loopback.mjs`（沿用现有远控联调脚本结构：起 relay + daemon + mock 上游）：v2 握手成功、pin 不符被拒、hello 多字段被拒、nonce 未回显被拒、旧 counter 重放被拒、篡改 transcriptHash 被拒、v1 回落可用、latch 后 v1 被拒、`unchanged / delta / 全量回落` 三条路径、ack 后 gap 补拉、版本不兼容返回 `-34010/-34011`、中继日志不出现方法名明文
- 模拟器：改代码后必须 `env -u CI npx expo start --clear`（本机 Metro 默认 CI 模式不监听文件变更）；本机无 Simulator.app 只能截图，完整交互需真机

## 7. 风险与未决问题

- 旧配对无法原地升级（没有安全通道取宿主公钥），只能重新配对；latch 必须在两个客户端都发版后再开
- counter 严格递增 ⇒ 每会话独立、重连必须重新握手；中继同角色重连会 `close(4000,"replaced")`，必须立即销毁会话，否则两条连接争抢 counter；不做多路复用，一个 pairing 一条会话
- 宿主长期私钥丢失 = 全部 v2 配对失效（是否需要导出/备份待定）
- 行增量与 `task.*` 事件的关系：事件仍是实时事实源，`remote.rows_changed` 只是提示，快照行是列表权威，漏提示靠 30s 兜底
- 最低版本用**协议版本整数**做硬校验（避免 semver 依赖与误拦当前 0.1.0 客户端），app 版本只做提示
- Web 端引入 noble 的打包体积影响需实测
