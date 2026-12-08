import SwiftUI
import UIKit

struct NewTaskSheet: View {
    let onCreated: (String) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @State private var prompt = ""
    @State private var workspace = UserDefaults.standard.string(forKey: "last-workspace") ?? ""
    @State private var isolation = "worktree"
    @State private var submitting = false

    private var recentWorkspaces: [String] {
        (UserDefaults.standard.stringArray(forKey: "recent-workspaces") ?? [])
            .filter { !$0.isEmpty && $0 != workspace }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack {
                            SectionCaption(text: "需求描述")
                            Spacer()
                            Text("\(prompt.count) 字")
                                .font(.caption2.monospaced())
                                .foregroundStyle(.tertiary)
                        }
                        ZStack(alignment: .topLeading) {
                            if prompt.isEmpty {
                                Text("描述你的需求，例如：给协议层补上单元测试并跑通…")
                                    .font(.subheadline)
                                    .foregroundStyle(.tertiary)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 12)
                            }
                            TextEditor(text: $prompt)
                                .font(.subheadline)
                                .scrollContentBackground(.hidden)
                                .frame(minHeight: 130)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                        }
                        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Theme.card))
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        SectionCaption(text: "项目目录（Mac 上的绝对路径）")
                        TextField("留空 = 桌面端当前目录", text: $workspace)
                            .font(.footnote.monospaced())
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .submitLabel(.done)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 12)
                            .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Theme.card))
                        if !recentWorkspaces.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    ForEach(recentWorkspaces.prefix(4), id: \.self) { path in
                                        Button {
                                            Haptics.selection()
                                            workspace = path
                                        } label: {
                                            Label((path as NSString).lastPathComponent, systemImage: "folder")
                                                .font(.caption)
                                                .lineLimit(1)
                                                .padding(.horizontal, 10)
                                                .padding(.vertical, 5)
                                                .background(Capsule().fill(Theme.card))
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        SectionCaption(text: "执行方式")
                        Picker("", selection: $isolation) {
                            Text("Git 工作树").tag("worktree")
                            Text("本地目录").tag("local")
                        }
                        .pickerStyle(.segmented)
                        Text(isolation == "worktree"
                             ? "在隔离工作树中执行，完成后审查 Diff 再决定是否应用（推荐，需项目为 Git 仓库）"
                             : "直接在项目目录中执行，写文件与高危命令仍需审批")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }

                    if let device = model.selectedDevice {
                        Label("将派发到 \(device.deviceName)\(device.online ? "" : "（离线，可能失败）")", systemImage: "desktopcomputer")
                            .font(.caption)
                            .foregroundStyle(device.online ? Color.secondary : Theme.warning)
                    }
                }
                .padding(20)
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("派发新任务")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        submit()
                    } label: {
                        if submitting {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("开始执行").fontWeight(.semibold)
                        }
                    }
                    .disabled(submitting || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .presentationDetents([.large])
    }

    private func submit() {
        submitting = true
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let ws = workspace.trimmingCharacters(in: .whitespacesAndNewlines)
        UserDefaults.standard.set(ws, forKey: "last-workspace")
        if !ws.isEmpty {
            var recent = UserDefaults.standard.stringArray(forKey: "recent-workspaces") ?? []
            recent.removeAll { $0 == ws }
            recent.insert(ws, at: 0)
            UserDefaults.standard.set(Array(recent.prefix(6)), forKey: "recent-workspaces")
        }
        Task {
            defer { submitting = false }
            do {
                let taskId = try await model.startTask(prompt: trimmedPrompt, workspace: ws, isolation: isolation)
                Haptics.success()
                dismiss()
                onCreated(taskId)
            } catch {
                Haptics.error()
                model.showBanner(error.localizedDescription)
            }
        }
    }
}

// MARK: - 审批中心

struct ApprovalsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @State private var confirmRejectAll = false

    private var sorted: [ApprovalItem] {
        model.pendingApprovals.sorted { ($0.createdAt ?? 0) < ($1.createdAt ?? 0) }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                if sorted.isEmpty {
                    EmptyStateView(
                        icon: "checkmark.shield",
                        title: "没有等待审批的操作",
                        subtitle: "桌面端执行到写文件 / 高危命令时会实时推送到这里",
                        iconColor: Theme.success
                    )
                } else {
                    LazyVStack(spacing: 12) {
                        HStack {
                            Text("\(sorted.count) 个操作等待处理")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("全部拒绝", role: .destructive) {
                                confirmRejectAll = true
                            }
                            .font(.caption.weight(.medium))
                            .accessibilityIdentifier("approvals.rejectAll")
                        }
                        ForEach(sorted) { item in
                            VStack(alignment: .leading, spacing: 6) {
                                if let task = model.tasks.first(where: { $0.id == item.taskId }) {
                                    Text(task.prompt.components(separatedBy: .newlines).first ?? item.taskId)
                                        .font(.caption2)
                                        .foregroundStyle(.tertiary)
                                        .lineLimit(1)
                                }
                                ApprovalCard(item: item) { approved in
                                    await model.resolveApproval(approvalId: item.approvalId, approved: approved)
                                }
                            }
                        }
                    }
                    .padding(16)
                }
            }
            .navigationTitle("审批中心")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
            .confirmationDialog("拒绝全部待审批操作？", isPresented: $confirmRejectAll, titleVisibility: .visible) {
                Button("全部拒绝", role: .destructive) {
                    Haptics.warning()
                    let items = sorted
                    Task {
                        for item in items {
                            await model.resolveApproval(approvalId: item.approvalId, approved: false)
                        }
                    }
                }
            } message: {
                Text("共 \(sorted.count) 个操作将被拒绝，对应节点会按失败处理。")
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - 设置

struct SettingsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @AppStorage("appearance") private var appearance = "system"
    @State private var serverURL = ""
    @State private var serverError: String?
    @State private var confirmLogout = false

    var body: some View {
        NavigationStack {
            Form {
                Section("账号") {
                    LabeledContent("邮箱", value: model.session?.user.email ?? "-")
                    if let name = model.session?.user.displayName, !name.isEmpty {
                        LabeledContent("昵称", value: name)
                    }
                }
                Section("外观") {
                    Picker("主题", selection: $appearance) {
                        Text("跟随系统").tag("system")
                        Text("浅色").tag("light")
                        Text("深色").tag("dark")
                    }
                    .pickerStyle(.segmented)
                }
                Section("连接") {
                    LabeledContent("中继状态", value: connectionLabel)
                    LabeledContent("桌面设备", value: model.selectedDevice?.deviceName ?? "未选择")
                    LabeledContent("设备状态", value: model.selectedDevice?.online == true ? "在线" : "离线")
                }
                Section {
                    TextField("http://127.0.0.1:9600", text: $serverURL)
                        .font(.footnote.monospaced())
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .keyboardType(.URL)
                        .onChange(of: serverURL) { _, _ in serverError = nil }
                    if let serverError {
                        Text(serverError)
                            .font(.caption2)
                            .foregroundStyle(Theme.danger)
                    }
                    Button("保存并重连") {
                        saveServer()
                    }
                    .font(.footnote)
                    .disabled(serverURL.trimmingCharacters(in: .whitespaces).isEmpty)
                } header: {
                    Text("服务器地址")
                } footer: {
                    Text("模拟器可用 127.0.0.1 直连本机中继；真机填 Mac 的局域网 / Tailscale IP 或公网 HTTPS 域名")
                        .font(.caption2)
                }
                Section {
                    Button("退出登录", role: .destructive) { confirmLogout = true }
                } footer: {
                    Text("MyAgent iOS v0.1.0 · 远程控制协议与桌面端 protocol-sdk 对齐")
                        .font(.caption2)
                }
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
            .onAppear { serverURL = model.api.baseURL.absoluteString }
            .confirmationDialog("退出登录？", isPresented: $confirmLogout, titleVisibility: .visible) {
                Button("退出登录", role: .destructive) {
                    model.logout()
                    dismiss()
                }
            }
        }
    }

    private func saveServer() {
        let trimmed = serverURL.trimmingCharacters(in: .whitespaces)
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(), ["http", "https"].contains(scheme),
              url.host != nil else {
            serverError = "地址格式不合法，需形如 http://host:port"
            Haptics.error()
            return
        }
        model.updateServerURL(trimmed)
        serverURL = model.api.baseURL.absoluteString
        Haptics.success()
        model.showBanner("已保存，正在重连")
    }

    private var connectionLabel: String {
        switch model.connection {
        case .connected: return "已连接"
        case .connecting: return "连接中…"
        case .disconnected: return "已断开"
        }
    }
}