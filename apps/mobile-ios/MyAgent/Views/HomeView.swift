import SwiftUI
import UIKit

struct HomeView: View {
    @Environment(AppModel.self) private var model
    @State private var path: [String] = []
    @State private var showNewTask = false
    @State private var showApprovals = false
    @State private var showSettings = false

    @State private var filter: TaskFilter = .all
    @State private var searchText = ""
    @State private var showSearch = false
    @State private var stopTarget: TaskRow?

    enum TaskFilter: String, CaseIterable, Identifiable {
        case all = "全部"
        case running = "执行中"
        case approval = "待审批"
        case completed = "已完成"
        case failed = "失败"
        var id: String { rawValue }
    }

    private var filteredTasks: [TaskRow] {
        var list = model.tasks
        switch filter {
        case .all: break
        case .running: list = list.filter { $0.isActive }
        case .approval: list = list.filter { model.pendingApprovalCount(for: $0.id) > 0 }
        case .completed: list = list.filter { $0.status == "completed" }
        case .failed: list = list.filter { $0.status == "failed" }
        }
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !query.isEmpty {
            list = list.filter {
                $0.prompt.lowercased().contains(query)
                    || $0.workspaceName.lowercased().contains(query)
                    || ($0.branchName ?? "").lowercased().contains(query)
            }
        }
        return list
    }

    private func count(for filter: TaskFilter) -> Int {
        switch filter {
        case .all: return model.tasks.count
        case .running: return model.tasks.filter { $0.isActive }.count
        case .approval: return model.tasks.filter { model.pendingApprovalCount(for: $0.id) > 0 }.count
        case .completed: return model.tasks.filter { $0.status == "completed" }.count
        case .failed: return model.tasks.filter { $0.status == "failed" }.count
        }
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    header
                    statusBanners
                    if model.pendingApprovals.count > 0 { approvalsBanner }
                    if model.devices.isEmpty { noDeviceHint }
                }
                .listRowInsets(EdgeInsets(top: 4, leading: 20, bottom: 4, trailing: 20))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)

                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        if showSearch { searchField }
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(TaskFilter.allCases) { f in
                                    FilterChip(title: f.rawValue, count: count(for: f), selected: filter == f) {
                                        withAnimation(.snappy) { filter = f }
                                    }
                                    .accessibilityIdentifier("home.filter.\(f.rawValue)")
                                }
                            }
                        }
                        .accessibilityIdentifier("home.filters")
                    }
                }
                .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 6, trailing: 20))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)

                Section {
                    if model.isSyncing && model.tasks.isEmpty {
                        ForEach(0..<3, id: \.self) { _ in
                            SkeletonTaskRow()
                                .listRowInsets(EdgeInsets(top: 5, leading: 20, bottom: 5, trailing: 20))
                                .listRowBackground(Color.clear)
                                .listRowSeparator(.hidden)
                        }
                    } else if filteredTasks.isEmpty {
                        emptyState
                            .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    } else {
                        ForEach(filteredTasks) { task in
                            taskRow(task)
                        }
                    }
                }
            }
            .listStyle(.plain)
            .refreshable {
                model.syncAll()
                try? await Task.sleep(nanoseconds: 600_000_000)
            }
            .safeAreaInset(edge: .bottom) { newTaskBar }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: String.self) { taskId in
                TaskDetailView(taskId: taskId)
            }
            .sheet(isPresented: $showNewTask) {
                NewTaskSheet { newTaskId in path.append(newTaskId) }
            }
            .sheet(isPresented: $showApprovals) { ApprovalsSheet() }
            .sheet(isPresented: $showSettings) { SettingsSheet() }
            .confirmationDialog("停止该任务？", isPresented: Binding(
                get: { stopTarget != nil },
                set: { if !$0 { stopTarget = nil } }
            ), titleVisibility: .visible) {
                Button("停止任务", role: .destructive) {
                    if let task = stopTarget {
                        Haptics.warning()
                        Task { await model.cancelTask(taskId: task.id) }
                    }
                    stopTarget = nil
                }
            } message: {
                Text("正在执行的节点将被中断，已产生的变更保留。")
            }
        }
    }

    // MARK: - 头部

    private var header: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 8) {
                Text("MyAgent")
                    .font(.system(size: 32, weight: .bold))
                deviceChip
            }
            Spacer()
            HStack(spacing: 8) {
                Button {
                    Haptics.tap()
                    withAnimation(.snappy) {
                        showSearch.toggle()
                        if !showSearch { searchText = "" }
                    }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(showSearch ? Color(.systemBackground) : .secondary)
                        .padding(10)
                        .background(Circle().fill(showSearch ? Color.primary : Theme.card))
                }
                Button {
                    showSettings = true
                } label: {
                    Image(systemName: "gearshape")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(.secondary)
                        .padding(10)
                        .background(Circle().fill(Theme.card))
                }
                .accessibilityIdentifier("home.settings")
            }
        }
        .padding(.top, 8)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(.tertiary)
            TextField("搜索需求 / 目录 / 分支", text: $searchText)
                .font(.footnote)
                .autocorrectionDisabled()
            if !searchText.isEmpty {
                Button {
                    searchText = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.tertiary)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: Theme.cornerField, style: .continuous).fill(Theme.card))
        .transition(.move(edge: .top).combined(with: .opacity))
    }

    private var deviceChip: some View {
        Menu {
            if model.devices.isEmpty {
                Text("暂无绑定设备")
            } else {
                ForEach(model.devices) { device in
                    Button {
                        Haptics.selection()
                        model.selectDevice(device.id)
                    } label: {
                        Label(
                            device.deviceName + (device.online ? "" : "（离线）"),
                            systemImage: device.id == model.selectedDeviceId ? "checkmark" : (device.online ? "circle.fill" : "circle")
                        )
                    }
                }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "desktopcomputer")
                    .font(.caption)
                Text(model.selectedDevice?.deviceName ?? "选择设备")
                    .font(.footnote.weight(.medium))
                Circle()
                    .fill(model.selectedDevice?.online == true ? Theme.success : Color.gray.opacity(0.5))
                    .frame(width: 6, height: 6)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(Capsule().fill(Theme.card))
        }
        .tint(.primary)
    }

    // MARK: - 状态条

    @ViewBuilder
    private var statusBanners: some View {
        if model.connection != .connected {
            bannerRow(
                icon: model.connection == .connecting ? nil : "wifi.slash",
                spinner: model.connection == .connecting,
                text: model.connection == .connecting ? "正在连接云端中继…" : "连接已断开，正在自动重试…"
            )
        } else if let device = model.selectedDevice, !device.online {
            bannerRow(icon: "desktopcomputer.trianglebadge.exclamationmark", spinner: false,
                      text: "桌面设备离线：请确认 Mac 端 Daemon 已启动并接入云端")
        }
    }

    private func bannerRow(icon: String?, spinner: Bool, text: String) -> some View {
        HStack(spacing: 8) {
            if spinner { ProgressView().controlSize(.mini) }
            if let icon { Image(systemName: icon) }
            Text(text)
        }
        .font(.caption)
        .foregroundStyle(Theme.warning)
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.cornerInner).fill(Theme.warning.opacity(0.1)))
    }

    private var approvalsBanner: some View {
        Button {
            Haptics.tap()
            showApprovals = true
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "exclamationmark.shield.fill")
                    .foregroundStyle(Theme.warning)
                Text("\(model.pendingApprovals.count) 个操作等待审批")
                    .font(.footnote.weight(.semibold))
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Theme.warning.opacity(0.12)))
        }
        .buttonStyle(PressableCardStyle())
        .accessibilityIdentifier("home.approvalsBanner")
    }

    private var noDeviceHint: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("尚未绑定桌面设备", systemImage: "desktopcomputer")
                .font(.footnote.weight(.semibold))
            Text("在 Web「账号与设备」页添加设备，复制生成的环境变量重启 Mac 端 Daemon 后，这里会自动出现在线设备。")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Theme.card))
    }

    // MARK: - 任务列表

    @ViewBuilder
    private var emptyState: some View {
        if model.tasks.isEmpty {
            EmptyStateView(
                icon: "tray",
                title: "还没有任务",
                subtitle: "把需求派发到 Mac 执行，进度与审批实时同步到手机",
                actionTitle: "派发第一个任务"
            ) { showNewTask = true }
        } else if !searchText.isEmpty {
            EmptyStateView(icon: "magnifyingglass", title: "没有匹配的任务", subtitle: "换个关键词，或清除搜索条件")
        } else {
            EmptyStateView(icon: "line.3.horizontal.decrease.circle", title: "该筛选下暂无任务", subtitle: "切换上方筛选查看其它状态的任务")
        }
    }

    private func taskRow(_ task: TaskRow) -> some View {
        Button {
            path.append(task.id)
        } label: {
            TaskRowView(task: task, approvalCount: model.pendingApprovalCount(for: task.id))
        }
        .buttonStyle(PressableCardStyle())
        .accessibilityIdentifier("home.task.\(task.id)")
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if task.isActive {
                Button(role: .destructive) {
                    stopTarget = task
                } label: {
                    Label("停止", systemImage: "stop.fill")
                }
            }
            Button {
                UIPasteboard.general.string = task.prompt
                Haptics.success()
                model.showBanner("已复制需求描述")
            } label: {
                Label("复制", systemImage: "doc.on.doc")
            }
            .tint(.gray)
        }
        .contextMenu {
            Button {
                UIPasteboard.general.string = task.prompt
                Haptics.success()
                model.showBanner("已复制需求描述")
            } label: {
                Label("复制需求描述", systemImage: "doc.on.doc")
            }
            Button {
                UIPasteboard.general.string = task.id
                model.showBanner("已复制任务 ID")
            } label: {
                Label("复制任务 ID", systemImage: "number")
            }
            if task.isActive {
                Button(role: .destructive) {
                    stopTarget = task
                } label: {
                    Label("停止任务", systemImage: "stop.fill")
                }
            }
        }
        .listRowInsets(EdgeInsets(top: 5, leading: 20, bottom: 5, trailing: 20))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private var newTaskBar: some View {
        Button {
            Haptics.tap()
            showNewTask = true
        } label: {
            HStack(spacing: 10) {
                Image(systemName: "plus.circle.fill")
                    .font(.system(size: 20))
                Text("派发新任务…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)
            .background(
                Capsule()
                    .fill(Theme.card)
                    .shadow(color: .black.opacity(0.08), radius: 10, y: 3)
            )
        }
        .buttonStyle(PressableCardStyle())
        .accessibilityIdentifier("home.newTask")
        .padding(.horizontal, 20)
        .padding(.bottom, 8)
    }
}

// MARK: - 任务行

struct TaskRowView: View {
    let task: TaskRow
    let approvalCount: Int

    private var title: String {
        task.prompt.components(separatedBy: .newlines).first { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? task.prompt
    }

    private var status: (text: String, color: Color, icon: String) {
        Theme.status(task.status, approvalCount: approvalCount)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            statusGlyph
                .frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 5) {
                Text(title)
                    .font(.subheadline.weight(.medium))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                HStack(spacing: 6) {
                    Text(task.workspaceName)
                    if let branch = task.branchName {
                        Label(branch, systemImage: "arrow.triangle.branch")
                            .lineLimit(1)
                    }
                    Text(TimeText.relative(task.updatedAt))
                    if task.round > 1 {
                        Text("第 \(task.round) 轮")
                    }
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            StatusBadge(text: status.text, color: status.color)
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: Theme.cornerCard, style: .continuous).fill(Theme.card))
    }

    @ViewBuilder
    private var statusGlyph: some View {
        if approvalCount > 0 {
            Image(systemName: "exclamationmark.shield.fill").foregroundStyle(Theme.warning)
        } else {
            switch task.status {
            case "running":
                ProgressView().controlSize(.small)
            case "queued":
                Image(systemName: "clock").foregroundStyle(.secondary)
            case "completed":
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.success)
            case "failed":
                Image(systemName: "xmark.octagon.fill").foregroundStyle(Theme.danger)
            case "cancelled":
                Image(systemName: "slash.circle").foregroundStyle(.secondary)
            default:
                Image(systemName: "exclamationmark.circle").foregroundStyle(.secondary)
            }
        }
    }
}