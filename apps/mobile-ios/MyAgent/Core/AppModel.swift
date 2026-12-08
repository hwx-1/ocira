import Foundation
import Observation

// MARK: - 线程时间线模型

/// 单个 DAG 节点的实时状态（dag.node_update 驱动）
@Observable
final class NodeState: Identifiable {
    let id: String
    var title: String
    var expertId: String
    var status: String   // pending | running | waiting_approval | completed | failed
    var output: String
    var isVerification: Bool

    init(id: String, title: String, expertId: String, status: String = "pending", output: String = "", isVerification: Bool = false) {
        self.id = id
        self.title = title
        self.expertId = expertId
        self.status = status
        self.output = output
        self.isVerification = isVerification
    }
}

/// 一轮执行的计划与节点组（task.followUp 续跑会产生新一轮）
@Observable
final class RoundState {
    let round: Int
    var plan: DagPlan?
    var nodes: [NodeState]

    init(round: Int, plan: DagPlan?, nodes: [NodeState]) {
        self.round = round
        self.plan = plan
        self.nodes = nodes
    }
}

enum ThreadItem: Identifiable {
    case prompt(id: String, text: String)
    case plan(id: String, round: RoundState)
    case followUp(id: String, round: Int, text: String)
    case approval(id: String, item: ApprovalItem)
    case note(id: String, icon: String, text: String)
    case finished(id: String, status: String)

    var id: String {
        switch self {
        case .prompt(let id, _), .plan(let id, _), .followUp(let id, _, _),
             .approval(let id, _), .note(let id, _, _), .finished(let id, _):
            return id
        }
    }
}

@Observable
final class TaskThread {
    let taskId: String
    var items: [ThreadItem] = []
    var ptyOutput: String = ""
    var loaded = false

    init(taskId: String) {
        self.taskId = taskId
    }
}

// MARK: - 全局状态

@MainActor
@Observable
final class AppModel {
    let api = CloudAPI()
    private(set) var relay: RelayClient!

    var session: CloudSession?
    var connection: RelayConnectionState = .disconnected
    var devices: [CloudDevice] = []
    var selectedDeviceId: String?
    var tasks: [TaskRow] = []
    var threads: [String: TaskThread] = [:]
    var pendingApprovals: [ApprovalItem] = []
    var banner: String?
    var isSyncing = false

    private var lastSeqByDevice: [String: Int] = [:]
    private var bannerTask: Task<Void, Never>?
    private static let deviceKey = "selected-device-id"

    init() {
        relay = RelayClient(api: api)
        session = api.session
        selectedDeviceId = UserDefaults.standard.string(forKey: Self.deviceKey)

        api.onSessionChange = { [weak self] newSession in
            guard let self else { return }
            self.session = newSession
            if newSession == nil {
                self.relay.stop()
                self.tasks = []
                self.threads = [:]
                self.pendingApprovals = []
                self.devices = []
                self.lastSeqByDevice = [:]
            } else {
                self.relay.restart()
            }
        }
        relay.onStateChange = { [weak self] state in self?.connection = state }
        relay.onDevices = { [weak self] devices in self?.updateDevices(devices) }
        relay.onReady = { [weak self] in self?.syncAll() }
        relay.onEvent = { [weak self] deviceId, event in self?.handleEvent(deviceId: deviceId, event: event) }

        if session != nil { relay.start() }
    }

    // MARK: - 设备

    var selectedDevice: CloudDevice? {
        devices.first { $0.id == selectedDeviceId }
    }

    private func updateDevices(_ list: [CloudDevice]) {
        devices = list
        if selectedDeviceId == nil || !list.contains(where: { $0.id == selectedDeviceId }) {
            let fallback = list.first(where: { $0.online }) ?? list.first
            selectedDeviceId = fallback?.id
            UserDefaults.standard.set(selectedDeviceId, forKey: Self.deviceKey)
            resetDeviceState()
        }
    }

    func selectDevice(_ id: String) {
        guard id != selectedDeviceId else { return }
        selectedDeviceId = id
        UserDefaults.standard.set(id, forKey: Self.deviceKey)
        resetDeviceState()
        syncAll()
    }

    private func resetDeviceState() {
        tasks = []
        threads = [:]
        pendingApprovals = []
    }

    // MARK: - 同步（首连 / 重连补拉）

    func syncAll() {
        guard connection == .connected, let deviceId = selectedDeviceId else { return }
        Task { [weak self] in
            guard let self else { return }
            self.isSyncing = true
            defer { self.isSyncing = false }
            do {
                async let tasksRaw = self.relay.callResult("task.list", params: ["limit": 50], deviceId: deviceId)
                async let approvalsRaw = self.relay.callResult("approval.list", deviceId: deviceId)
                let since = self.lastSeqByDevice[deviceId] ?? 0
                async let eventsRaw = self.relay.callResult(
                    "task.events", params: ["sinceSeq": since, "limit": 2000], deviceId: deviceId
                )
                self.tasks = try await JSONUtil.decode([TaskRow].self, from: tasksRaw)
                let listed = try await JSONUtil.decode([ApprovalItem].self, from: approvalsRaw)
                for item in listed where !self.pendingApprovals.contains(where: { $0.approvalId == item.approvalId }) {
                    self.pendingApprovals.append(item)
                }
                if let dict = try await eventsRaw as? [String: Any],
                   let rows = dict["events"] as? [[String: Any]] {
                    for row in rows {
                        guard var event = row["event"] as? [String: Any] else { continue }
                        if let seq = JSONUtil.int(row, "seq") { event["seq"] = seq }
                        if event["taskId"] == nil, let tid = row["taskId"] { event["taskId"] = tid }
                        self.handleEvent(deviceId: deviceId, event: event)
                    }
                }
            } catch {
                self.showBanner(error.localizedDescription)
            }
        }
    }

    private var refreshTasksTask: Task<Void, Never>?

    /// 合并短时间内的多次刷新（回放期间 finished/worktree 事件会密集触发）
    func refreshTasks() {
        guard connection == .connected, selectedDeviceId != nil else { return }
        guard refreshTasksTask == nil else { return }
        refreshTasksTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard let self else { return }
            self.refreshTasksTask = nil
            guard self.connection == .connected, let deviceId = self.selectedDeviceId else { return }
            do {
                let raw = try await self.relay.callResult("task.list", params: ["limit": 50], deviceId: deviceId)
                self.tasks = try JSONUtil.decode([TaskRow].self, from: raw)
            } catch {
                self.showBanner(error.localizedDescription)
            }
        }
    }

    // MARK: - 事件处理

    private func handleEvent(deviceId: String, event: [String: Any]) {
        guard let type = JSONUtil.string(event, "type") else { return }
        if type == "relay.error" {
            showBanner(JSONUtil.string(event, "message") ?? "中继错误")
            return
        }
        // seq 去重（任务级事件由 daemon 持久化并附带全局递增序号）
        if let seq = JSONUtil.int(event, "seq") {
            let last = lastSeqByDevice[deviceId] ?? 0
            if seq <= last { return }
            lastSeqByDevice[deviceId] = seq
        }
        guard let taskId = JSONUtil.string(event, "taskId") else { return }
        let thread = ensureThread(taskId)
        let seq = JSONUtil.int(event, "seq")
        let itemId = seq.map { "e\($0)" } ?? UUID().uuidString

        switch type {
        case "dag.plan_created":
            guard !thread.items.contains(where: { $0.id == itemId }) else { return }
            let plan = try? JSONUtil.decode(DagPlan.self, from: event["plan"] ?? [:])
            let nodes = (plan?.nodes ?? []).map {
                NodeState(id: $0.id, title: $0.title, expertId: $0.expertId, isVerification: $0.isVerificationStep)
            }
            let round = RoundState(round: taskRound(taskId), plan: plan, nodes: nodes)
            thread.items.append(.plan(id: itemId, round: round))

        case "dag.node_update":
            let nodeId = JSONUtil.string(event, "nodeId") ?? ""
            let chunk = JSONUtil.string(event, "outputChunk") ?? ""
            let status = JSONUtil.string(event, "status") ?? "running"
            let title = JSONUtil.string(event, "title")
            let expertId = JSONUtil.string(event, "expertId") ?? ""
            // 找到包含该节点的最近一轮计划；找不到（回放裁剪等）则建隐式轮
            var target: RoundState?
            for item in thread.items.reversed() {
                if case .plan(_, let round) = item, round.nodes.contains(where: { $0.id == nodeId }) {
                    target = round
                    break
                }
            }
            if target == nil {
                let round = RoundState(round: taskRound(taskId), plan: nil, nodes: [])
                thread.items.append(.plan(id: "implicit_\(nodeId)_\(itemId)", round: round))
                target = round
            }
            if let round = target {
                if let node = round.nodes.first(where: { $0.id == nodeId }) {
                    node.status = status
                    if let title, !title.isEmpty { node.title = title }
                    node.output += chunk
                    if node.output.count > 40_000 { node.output = String(node.output.suffix(40_000)) }
                } else {
                    round.nodes.append(NodeState(id: nodeId, title: title ?? nodeId, expertId: expertId, status: status, output: chunk))
                }
            }

        case "task.queued":
            updateTaskStatus(taskId, "queued")
            let position = JSONUtil.int(event, "position") ?? 0
            appendUnique(thread, .note(id: itemId, icon: "clock", text: "排队中，前方还有 \(position) 个任务"))

        case "task.started":
            updateTaskStatus(taskId, "running")

        case "task.finished":
            let status = JSONUtil.string(event, "status") ?? "completed"
            updateTaskStatus(taskId, status)
            appendUnique(thread, .finished(id: itemId, status: status))
            refreshTasks()

        case "task.follow_up":
            let prompt = JSONUtil.string(event, "prompt") ?? ""
            let round = JSONUtil.int(event, "round") ?? 2
            if let idx = tasks.firstIndex(where: { $0.id == taskId }) { tasks[idx].round = round }
            appendUnique(thread, .followUp(id: itemId, round: round, text: prompt))

        case "approval.required":
            guard var item = try? JSONUtil.decode(ApprovalItem.self, from: event) else { return }
            item.resolved = false
            if !pendingApprovals.contains(where: { $0.approvalId == item.approvalId }) {
                pendingApprovals.append(item)
            }
            appendUnique(thread, .approval(id: itemId, item: item))

        case "approval.resolved":
            let approvalId = JSONUtil.string(event, "approvalId") ?? ""
            let approved = event["approved"] as? Bool ?? false
            pendingApprovals.removeAll { $0.approvalId == approvalId }
            thread.items = thread.items.map { item in
                if case .approval(let id, var approval) = item, approval.approvalId == approvalId {
                    approval.resolved = true
                    approval.approved = approved
                    return .approval(id: id, item: approval)
                }
                return item
            }

        case "pty.stdout":
            let chunk = JSONUtil.string(event, "chunk") ?? ""
            thread.ptyOutput += chunk
            if thread.ptyOutput.count > 20_000 { thread.ptyOutput = String(thread.ptyOutput.suffix(20_000)) }

        case "worktree.created":
            let branch = JSONUtil.string(event, "branch") ?? ""
            appendUnique(thread, .note(id: itemId, icon: "arrow.triangle.branch", text: "已创建隔离工作树 · \(branch)"))
            refreshTasks()

        case "worktree.committed":
            let branch = JSONUtil.string(event, "branch") ?? ""
            let files = JSONUtil.int(event, "changedFiles") ?? 0
            let hasChanges = (event["hasChanges"] as? Bool) ?? (files > 0)
            appendUnique(thread, .note(id: itemId, icon: "checkmark.seal",
                                       text: hasChanges ? "变更已提交到 \(branch)（\(files) 个文件），可审查后应用" : "本轮无文件变更"))
            refreshTasks()

        case "worktree.applied":
            appendUnique(thread, .note(id: itemId, icon: "arrow.down.doc", text: "变更已应用到项目工作目录"))
            refreshTasks()

        case "worktree.discarded":
            appendUnique(thread, .note(id: itemId, icon: "trash", text: "隔离工作树已丢弃"))
            refreshTasks()

        case "job.started":
            let command = JSONUtil.string(event, "command") ?? ""
            appendUnique(thread, .note(id: itemId, icon: "terminal", text: "后台命令启动：\(command)"))

        case "job.finished":
            let status = JSONUtil.string(event, "status") ?? ""
            appendUnique(thread, .note(id: itemId, icon: "terminal", text: "后台命令结束（\(status)）"))

        default:
            break // chat.* / models.updated 等移动端 v1 不消费
        }
    }

    private func appendUnique(_ thread: TaskThread, _ item: ThreadItem) {
        guard !thread.items.contains(where: { $0.id == item.id }) else { return }
        thread.items.append(item)
    }

    private func taskRound(_ taskId: String) -> Int {
        tasks.first { $0.id == taskId }?.round ?? 1
    }

    private func updateTaskStatus(_ taskId: String, _ status: String) {
        if let idx = tasks.firstIndex(where: { $0.id == taskId }) {
            tasks[idx].status = status
            tasks[idx].updatedAt = Date().timeIntervalSince1970 * 1000
        } else {
            refreshTasks()
        }
    }

    private func ensureThread(_ taskId: String) -> TaskThread {
        if let existing = threads[taskId] { return existing }
        let thread = TaskThread(taskId: taskId)
        if let task = tasks.first(where: { $0.id == taskId }) {
            thread.items.append(.prompt(id: "prompt", text: task.prompt))
        }
        threads[taskId] = thread
        return thread
    }

    // MARK: - 打开线程（全量回放重建）

    func openThread(_ taskId: String) {
        guard let deviceId = selectedDeviceId, connection == .connected else { return }
        let thread = ensureThread(taskId)
        Task { [weak self] in
            guard let self else { return }
            do {
                // 任务行可能尚未同步到（如刚派发即跳转）：先补拉，保证首条需求气泡完整
                if !self.tasks.contains(where: { $0.id == taskId }) {
                    let listRaw = try await self.relay.callResult("task.list", params: ["limit": 50], deviceId: deviceId)
                    self.tasks = try JSONUtil.decode([TaskRow].self, from: listRaw)
                }
                let raw = try await self.relay.callResult(
                    "task.events", params: ["taskId": taskId, "sinceSeq": 0, "limit": 2000], deviceId: deviceId
                )
                guard let dict = raw as? [String: Any], let rows = dict["events"] as? [[String: Any]] else { return }
                // 重建：清空后按历史回放（不走去重，回放事件 seq 均 ≤ lastSeq）
                thread.items = []
                thread.ptyOutput = ""
                if let task = self.tasks.first(where: { $0.id == taskId }) {
                    thread.items.append(.prompt(id: "prompt", text: task.prompt))
                }
                for row in rows {
                    guard var event = row["event"] as? [String: Any] else { continue }
                    if let seq = JSONUtil.int(row, "seq") { event["seq"] = seq }
                    if event["taskId"] == nil { event["taskId"] = taskId }
                    self.replayEvent(thread: thread, event: event)
                }
                thread.loaded = true
            } catch {
                self.showBanner(error.localizedDescription)
            }
        }
    }

    /// 回放专用：绕过全局 seq 去重，直接落到指定线程（水位只增不减）
    private func replayEvent(thread: TaskThread, event: [String: Any]) {
        let key = selectedDeviceId ?? ""
        let last = lastSeqByDevice[key] ?? 0
        if let seq = JSONUtil.int(event, "seq") {
            lastSeqByDevice[key] = seq - 1
            handleEvent(deviceId: key, event: event)
            lastSeqByDevice[key] = max(last, seq)
        } else {
            handleEvent(deviceId: key, event: event)
            lastSeqByDevice[key] = last
        }
    }

    // MARK: - 用户操作

    func startTask(prompt: String, workspace: String, isolation: String) async throws -> String {
        guard let deviceId = selectedDeviceId else {
            throw RpcError(code: CloudErrorCode.deviceNotFound, message: "请先选择桌面设备")
        }
        var params: [String: Any] = ["prompt": prompt, "isolation": isolation]
        let ws = workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        if !ws.isEmpty { params["workspace"] = ws }
        let raw = try await relay.callResult("task.start", params: params, deviceId: deviceId)
        guard let dict = raw as? [String: Any], let taskId = JSONUtil.string(dict, "taskId") else {
            throw RpcError(code: -32603, message: "任务创建响应异常")
        }
        refreshTasks()
        return taskId
    }

    func followUp(taskId: String, prompt: String) async throws {
        guard let deviceId = selectedDeviceId else { return }
        _ = try await relay.callResult("task.followUp", params: ["taskId": taskId, "prompt": prompt], deviceId: deviceId)
    }

    func cancelTask(taskId: String) async {
        guard let deviceId = selectedDeviceId else { return }
        do {
            let raw = try await relay.callResult("task.cancel", params: ["taskId": taskId], deviceId: deviceId)
            if let dict = raw as? [String: Any], JSONUtil.string(dict, "message") != nil,
               !(dict["cancelled"] as? Bool ?? false) {
                showBanner(JSONUtil.string(dict, "message") ?? "任务已结束")
            }
        } catch {
            showBanner(error.localizedDescription)
        }
    }

    func resolveApproval(approvalId: String, approved: Bool) async {
        guard let deviceId = selectedDeviceId else { return }
        do {
            let raw = try await relay.callResult(
                "approval.resolve", params: ["approvalId": approvalId, "approved": approved], deviceId: deviceId
            )
            let resolved = (raw as? [String: Any])?["resolved"] as? Bool ?? false
            if resolved {
                pendingApprovals.removeAll { $0.approvalId == approvalId }
            } else {
                showBanner("该审批已失效（可能已超时或被其他端处理）")
                pendingApprovals.removeAll { $0.approvalId == approvalId }
            }
        } catch {
            showBanner(error.localizedDescription)
        }
    }

    func loadDiff(taskId: String) async throws -> WorktreeDiffResult {
        guard let deviceId = selectedDeviceId else {
            throw RpcError(code: CloudErrorCode.deviceNotFound, message: "请先选择桌面设备")
        }
        let raw = try await relay.callResult("worktree.diff", params: ["taskId": taskId], deviceId: deviceId)
        return try JSONUtil.decode(WorktreeDiffResult.self, from: raw)
    }

    func applyWorktree(taskId: String) async {
        guard let deviceId = selectedDeviceId else { return }
        do {
            _ = try await relay.callResult("worktree.apply", params: ["taskId": taskId], deviceId: deviceId)
        } catch {
            showBanner(error.localizedDescription)
        }
    }

    func discardWorktree(taskId: String) async {
        guard let deviceId = selectedDeviceId else { return }
        do {
            _ = try await relay.callResult("worktree.discard", params: ["taskId": taskId], deviceId: deviceId)
        } catch {
            showBanner(error.localizedDescription)
        }
    }

    // MARK: - 其它

    func pendingApprovalCount(for taskId: String) -> Int {
        pendingApprovals.filter { $0.taskId == taskId }.count
    }

    func showBanner(_ message: String) {
        banner = message
        bannerTask?.cancel()
        bannerTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 3_500_000_000)
            guard !Task.isCancelled else { return }
            self?.banner = nil
        }
    }

    func handleForeground() {
        guard session != nil else { return }
        relay.restart()
    }

    func updateServerURL(_ url: String) {
        api.updateServerURL(url)
        if session != nil { relay.restart() }
    }

    func logout() {
        Task { await api.logout() }
    }
}