import SwiftUI
import UIKit

struct TaskDetailView: View {
    let taskId: String
    @Environment(AppModel.self) private var model

    @State private var followUpText = ""
    @State private var sending = false
    @State private var showPty = false
    @State private var showWorktreeDiff = false
    @State private var worktreeDiff: WorktreeDiffResult?
    @State private var diffLoading = false
    @State private var confirmStop = false

    // 时间线跟随：开启时新事件自动滚到底；关闭时累积未读，提供一键回到底部
    @State private var autoFollow = true
    @State private var unseenCount = 0

    private var task: TaskRow? { model.tasks.first { $0.id == taskId } }
    private var thread: TaskThread? { model.threads[taskId] }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    if let thread {
                        ForEach(thread.items) { item in
                            itemView(item)
                        }
                        if !thread.ptyOutput.isEmpty { ptyCard(thread) }
                    } else {
                        HStack { Spacer(); ProgressView(); Spacer() }
                            .padding(.vertical, 40)
                    }
                    if let task, task.isolation == "worktree" { worktreeCard(task) }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            }
            .onChange(of: thread?.items.count ?? 0) { old, new in
                if autoFollow {
                    withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
                } else if new > old {
                    unseenCount += new - old
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if !autoFollow {
                    Button {
                        Haptics.tap()
                        unseenCount = 0
                        autoFollow = true
                        withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrow.down")
                                .font(.caption.weight(.bold))
                            if unseenCount > 0 {
                                Text("\(unseenCount) 条新进展")
                                    .font(.caption.weight(.medium))
                            } else {
                                Text("回到最新")
                                    .font(.caption.weight(.medium))
                            }
                        }
                        .foregroundStyle(Color(.systemBackground))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(Capsule().fill(Color.primary))
                        .shadow(color: .black.opacity(0.15), radius: 8, y: 2)
                    }
                    .buttonStyle(.plain)
                    .padding(.trailing, 16)
                    .padding(.bottom, 8)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.snappy, value: autoFollow)
        }
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle(task?.workspaceName ?? "任务")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                HStack(spacing: 14) {
                    Button {
                        Haptics.selection()
                        autoFollow.toggle()
                        if autoFollow { unseenCount = 0 }
                    } label: {
                        Image(systemName: autoFollow ? "arrow.down.to.line.circle.fill" : "arrow.down.to.line.circle")
                            .font(.system(size: 17))
                            .foregroundStyle(autoFollow ? Color.primary : Color.secondary)
                    }
                    if task?.isActive == true {
                        Button("停止", role: .destructive) {
                            confirmStop = true
                        }
                        .font(.footnote.weight(.medium))
                    }
                }
            }
        }
        .safeAreaInset(edge: .bottom) { composer }
        .onAppear { model.openThread(taskId) }
        .sheet(isPresented: $showWorktreeDiff) {
            WorktreeDiffSheet(
                result: worktreeDiff,
                loading: diffLoading,
                canMutate: task?.isActive == false && task?.worktreeState == "active",
                onApply: {
                    Task {
                        await model.applyWorktree(taskId: taskId)
                        showWorktreeDiff = false
                    }
                },
                onDiscard: {
                    Task {
                        await model.discardWorktree(taskId: taskId)
                        showWorktreeDiff = false
                    }
                }
            )
        }
        .confirmationDialog("停止该任务？", isPresented: $confirmStop, titleVisibility: .visible) {
            Button("停止任务", role: .destructive) {
                Haptics.warning()
                Task { await model.cancelTask(taskId: taskId) }
            }
        } message: {
            Text("正在执行的节点将被中断，已产生的变更保留。")
        }
    }

    // MARK: - 时间线条目

    @ViewBuilder
    private func itemView(_ item: ThreadItem) -> some View {
        switch item {
        case .prompt(_, let text):
            UserBubble(text: text)
        case .plan(_, let round):
            PlanCard(round: round)
        case .followUp(_, let round, let text):
            UserBubble(text: text, caption: "第 \(round) 轮追加")
        case .approval(_, let approval):
            ApprovalCard(item: approval) { approved in
                await model.resolveApproval(approvalId: approval.approvalId, approved: approved)
            }
        case .note(_, let icon, let text):
            Label(text, systemImage: icon)
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .finished(_, let status):
            FinishedBanner(status: status)
        }
    }

    // MARK: - 终端输出

    private func ptyCard(_ thread: TaskThread) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy) { showPty.toggle() }
            } label: {
                HStack {
                    Label("终端输出", systemImage: "terminal")
                        .font(.caption.bold())
                        .foregroundStyle(.secondary)
                    Spacer()
                    Image(systemName: showPty ? "chevron.up" : "chevron.down")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
            }
            .buttonStyle(.plain)
            if showPty {
                ScrollView {
                    Text(thread.ptyOutput)
                        .font(.system(.caption2, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                }
                .frame(maxHeight: 260)
                .background(RoundedRectangle(cornerRadius: Theme.cornerInner).fill(Theme.cardInner))
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.cornerCard, style: .continuous).fill(Theme.card))
    }

    // MARK: - 工作树变更审查

    private func worktreeCard(_ task: TaskRow) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("变更审查", systemImage: "arrow.triangle.branch")
                    .font(.caption.bold())
                    .foregroundStyle(.secondary)
                Spacer()
                StatusBadge(text: stateLabel(task.worktreeState), color: stateColor(task.worktreeState))
            }
            if let branch = task.branchName {
                Text(branch)
                    .font(.caption.monospaced())
                    .foregroundStyle(.secondary)
            }
            Button {
                loadDiff()
            } label: {
                HStack(spacing: 6) {
                    if diffLoading { ProgressView().controlSize(.mini) }
                    Text("查看 Diff")
                }
                .font(.footnote.weight(.medium))
                .frame(maxWidth: .infinity)
                .padding(.vertical, 9)
            }
            .buttonStyle(.bordered)
            .tint(.primary)
            .disabled(diffLoading)
            .accessibilityIdentifier("detail.viewDiff")
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.cornerCard, style: .continuous).fill(Theme.card))
    }

    private func stateLabel(_ state: String?) -> String {
        switch state {
        case "applied": return "已应用"
        case "discarded": return "已丢弃"
        default: return "待审查"
        }
    }

    private func stateColor(_ state: String?) -> Color {
        switch state {
        case "applied": return Theme.success
        case "discarded": return .secondary
        default: return Theme.warning
        }
    }

    private func loadDiff() {
        diffLoading = true
        showWorktreeDiff = true
        Task {
            defer { diffLoading = false }
            do {
                worktreeDiff = try await model.loadDiff(taskId: taskId)
            } catch {
                model.showBanner(error.localizedDescription)
                showWorktreeDiff = false
            }
        }
    }

    // MARK: - 追加指令输入框

    private var composer: some View {
        VStack(spacing: 6) {
            if task?.isActive == true {
                Text("本轮执行中，完成后可追加指令")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            } else if followUpText.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(["继续完善实现", "补充单元测试", "修复上面的报错"], id: \.self) { suggestion in
                            Button {
                                Haptics.tap()
                                followUpText = suggestion
                            } label: {
                                Text(suggestion)
                                    .font(.caption)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(Capsule().fill(Theme.card))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            HStack(alignment: .bottom, spacing: 10) {
                TextField("追加指令，继续这项工作…", text: $followUpText, axis: .vertical)
                    .lineLimit(1...5)
                    .font(.subheadline)
                    .submitLabel(.send)
                    .onSubmit { if canSend { sendFollowUp() } }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(Capsule().fill(Theme.card))
                    .disabled(task?.isActive == true || sending)
                    .accessibilityIdentifier("detail.composer")
                Button {
                    sendFollowUp()
                } label: {
                    if sending {
                        ProgressView().controlSize(.small)
                            .frame(width: 32, height: 32)
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 32))
                            .foregroundStyle(canSend ? Color.primary : Color.gray.opacity(0.4))
                    }
                }
                .disabled(!canSend)
                .accessibilityIdentifier("detail.send")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.bar)
    }

    private var canSend: Bool {
        !followUpText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && task?.isActive == false
            && !sending
    }

    private func sendFollowUp() {
        let prompt = followUpText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else { return }
        sending = true
        Haptics.tap()
        Task {
            defer { sending = false }
            do {
                try await model.followUp(taskId: taskId, prompt: prompt)
                followUpText = ""
                autoFollow = true
            } catch {
                Haptics.error()
                model.showBanner(error.localizedDescription)
            }
        }
    }
}

// MARK: - 工作树 Diff 页（按文件分组审查）

struct WorktreeDiffSheet: View {
    let result: WorktreeDiffResult?
    let loading: Bool
    let canMutate: Bool
    let onApply: () -> Void
    let onDiscard: () -> Void
    @Environment(\.dismiss) private var dismiss

    @State private var confirmApply = false
    @State private var confirmDiscard = false

    private var files: [FileDiff] {
        guard let result, !result.diff.isEmpty else { return [] }
        return DiffParser.files(from: result.diff)
    }

    var body: some View {
        NavigationStack {
            Group {
                if loading {
                    VStack(spacing: 12) {
                        ProgressView()
                        Text("正在生成 Diff…").font(.footnote).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let result {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(spacing: 8) {
                                Label(result.branch, systemImage: "arrow.triangle.branch")
                                Text("\(result.changedFiles) 个文件")
                                Text("基线 \(String(result.baseRef.prefix(8)))")
                            }
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)

                            if files.isEmpty {
                                EmptyStateView(icon: "checkmark.seal", title: "本轮无文件变更", subtitle: "任务分支与基线一致", iconColor: Theme.success)
                            } else {
                                ForEach(files) { file in
                                    FileDiffSection(file: file)
                                }
                            }
                        }
                        .padding(16)
                    }
                } else {
                    EmptyStateView(icon: "doc.questionmark", title: "暂无数据", subtitle: "关闭后重新打开以加载 Diff")
                }
            }
            .safeAreaInset(edge: .bottom) {
                if canMutate {
                    HStack(spacing: 10) {
                        Button {
                            confirmDiscard = true
                        } label: {
                            Text("丢弃变更")
                                .font(.footnote.weight(.medium))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 11)
                        }
                        .buttonStyle(.bordered)
                        .tint(Theme.danger)
                        .accessibilityIdentifier("diff.discard")

                        Button {
                            confirmApply = true
                        } label: {
                            Text("应用到项目目录")
                                .font(.footnote.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 11)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.primary)
                        .accessibilityIdentifier("diff.apply")
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .background(.bar)
                }
            }
            .navigationTitle("变更审查")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        UIPasteboard.general.string = result?.diff ?? ""
                        Haptics.success()
                    } label: {
                        Image(systemName: "doc.on.doc")
                    }
                    .disabled(result == nil)
                }
            }
            .confirmationDialog("应用变更到项目目录？", isPresented: $confirmApply, titleVisibility: .visible) {
                Button("应用变更") {
                    Haptics.success()
                    onApply()
                }
            } message: {
                Text("任务分支的变更将合并进项目工作目录。")
            }
            .confirmationDialog("丢弃隔离工作树？", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("丢弃全部变更", role: .destructive) {
                    Haptics.warning()
                    onDiscard()
                }
            } message: {
                Text("该任务分支上的未应用变更将被永久丢弃，无法恢复。")
            }
        }
    }
}