import SwiftUI
import UIKit

// MARK: - 用户消息气泡

struct UserBubble: View {
    let text: String
    var caption: String?

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if let caption {
                Text(caption)
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            Text(text)
                .font(.subheadline)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Theme.card))
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }
}

// MARK: - 代码块

struct CodeBlock: View {
    let code: String
    var copyable = true

    var body: some View {
        VStack(alignment: .trailing, spacing: 0) {
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(10)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if copyable {
                Button {
                    UIPasteboard.general.string = code
                    Haptics.success()
                } label: {
                    Label("复制", systemImage: "doc.on.doc")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                }
                .buttonStyle(.plain)
            }
        }
        .background(RoundedRectangle(cornerRadius: Theme.cornerInner, style: .continuous).fill(Theme.cardInner))
    }
}

// MARK: - Diff 渲染

struct DiffLinesView: View {
    let diff: String

    private var lines: [String] {
        diff.components(separatedBy: "\n")
    }

    var body: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line.isEmpty ? " " : line)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(foreground(for: line))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 1)
                    .background(background(for: line))
            }
        }
    }

    private func foreground(for line: String) -> Color {
        if line.hasPrefix("+++") || line.hasPrefix("---") { return .secondary }
        if line.hasPrefix("+") { return Theme.success }
        if line.hasPrefix("-") { return Theme.danger }
        if line.hasPrefix("@@") { return Theme.running }
        if line.hasPrefix("diff --git") || line.hasPrefix("index ") { return .secondary }
        return .primary
    }

    private func background(for line: String) -> Color {
        if line.hasPrefix("+++") || line.hasPrefix("---") { return .clear }
        if line.hasPrefix("+") { return Theme.success.opacity(0.12) }
        if line.hasPrefix("-") { return Theme.danger.opacity(0.12) }
        if line.hasPrefix("@@") { return Theme.running.opacity(0.08) }
        return .clear
    }
}

/// 通用 Diff 全屏查看页
struct DiffTextSheet: View {
    let title: String
    let diff: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView([.vertical, .horizontal]) {
                DiffLinesView(diff: diff)
                    .padding(.vertical, 8)
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        UIPasteboard.general.string = diff
                        Haptics.success()
                    } label: {
                        Image(systemName: "doc.on.doc")
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }
}

// MARK: - 审批卡片

struct ApprovalCard: View {
    let item: ApprovalItem
    let onResolve: (Bool) async -> Void

    @State private var showFullDiff = false
    @State private var resolving = false
    @State private var confirmHighRisk = false

    private var actionLabel: String {
        item.actionType == "pty.execCommand" ? "终端命令" : "写入文件"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label(
                    item.riskLevel == nil ? "等待审批" : (item.isHighRisk ? "高风险操作" : "中风险操作"),
                    systemImage: "exclamationmark.shield.fill"
                )
                .font(.caption.bold())
                .foregroundStyle(item.isHighRisk ? Theme.danger : Theme.warning)
                Spacer()
                Text(actionLabel)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            Text(item.summary)
                .font(.footnote)

            if let command = item.payload.command {
                CodeBlock(code: command)
            }
            if let filePath = item.payload.filePath {
                Label(filePath, systemImage: "doc")
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            if let diff = item.payload.unifiedDiff, !diff.isEmpty {
                DiffLinesView(diff: previewLines(diff))
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                Button {
                    Haptics.tap()
                    showFullDiff = true
                } label: {
                    Label("查看完整 Diff", systemImage: "arrow.up.left.and.arrow.down.right")
                        .font(.caption)
                }
                .tint(.primary)
            }

            if item.resolved == true {
                Label(
                    item.approved == true ? "已放行" : "已拒绝",
                    systemImage: item.approved == true ? "checkmark.circle.fill" : "xmark.circle.fill"
                )
                .font(.caption.weight(.medium))
                .foregroundStyle(item.approved == true ? Theme.success : .secondary)
            } else {
                HStack(spacing: 6) {
                    Image(systemName: "clock")
                        .font(.caption2)
                    Text("等待 \(TimeText.relative(item.createdAt ?? Date().timeIntervalSince1970 * 1000))")
                        .font(.caption2)
                }
                .foregroundStyle(.tertiary)

                HStack(spacing: 10) {
                    Button {
                        resolving = true
                        Task {
                            Haptics.warning()
                            await onResolve(false)
                            resolving = false
                        }
                    } label: {
                        Text("拒绝")
                            .font(.footnote.weight(.medium))
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                    }
                    .buttonStyle(.bordered)
                    .tint(.secondary)
                    .disabled(resolving)
                    .accessibilityIdentifier("approval.reject")

                    Button {
                        if item.isHighRisk {
                            confirmHighRisk = true
                        } else {
                            approve()
                        }
                    } label: {
                        Group {
                            if resolving {
                                ProgressView().controlSize(.small).tint(Color(.systemBackground))
                            } else {
                                Text(item.isHighRisk ? "放行（高风险）" : "放行")
                                    .font(.footnote.weight(.semibold))
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(item.isHighRisk ? Theme.danger : Color.primary)
                    .disabled(resolving)
                    .accessibilityIdentifier("approval.approve")
                }
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: Theme.cornerCard, style: .continuous)
                .fill(item.resolved == true ? Theme.card : (item.isHighRisk ? Theme.danger.opacity(0.07) : Theme.warning.opacity(0.08)))
        )
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cornerCard, style: .continuous)
                .strokeBorder(
                    item.resolved == true ? Color.clear : (item.isHighRisk ? Theme.danger.opacity(0.4) : Theme.warning.opacity(0.35)),
                    lineWidth: 1
                )
        )
        .sheet(isPresented: $showFullDiff) {
            DiffTextSheet(title: item.summary, diff: item.payload.unifiedDiff ?? "")
        }
        .confirmationDialog("确认放行高风险操作？", isPresented: $confirmHighRisk, titleVisibility: .visible) {
            Button("确认放行", role: .destructive) { approve() }
        } message: {
            Text(item.summary + "\n该操作被标记为高风险，放行后立即在桌面端执行。")
        }
    }

    private func approve() {
        resolving = true
        Task {
            await onResolve(true)
            Haptics.success()
            resolving = false
        }
    }

    private func previewLines(_ diff: String) -> String {
        let lines = diff.components(separatedBy: "\n")
        if lines.count <= 12 { return diff }
        return lines.prefix(12).joined(separator: "\n") + "\n…"
    }
}

// MARK: - DAG 计划卡片

struct PlanCard: View {
    let round: RoundState
    @State private var expanded: Set<String> = []

    private var doneCount: Int {
        round.nodes.filter { $0.status == "completed" || $0.status == "failed" }.count
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label(round.round > 1 ? "执行计划 · 第 \(round.round) 轮" : "执行计划", systemImage: "list.bullet.rectangle")
                    .font(.caption.bold())
                    .foregroundStyle(.secondary)
                Spacer()
                if !round.nodes.isEmpty {
                    Text("\(doneCount)/\(round.nodes.count)")
                        .font(.caption2.monospaced().weight(.medium))
                        .foregroundStyle(doneCount == round.nodes.count ? Theme.success : .secondary)
                }
            }
            if let summary = round.plan?.goalSummary, !summary.isEmpty {
                Text(summary)
                    .font(.footnote)
                    .foregroundStyle(.primary.opacity(0.85))
            }
            if !round.nodes.isEmpty {
                ProgressView(value: Double(doneCount), total: Double(round.nodes.count))
                    .tint(Theme.success)
            }
            VStack(spacing: 6) {
                ForEach(round.nodes) { node in
                    NodeRow(node: node, isExpanded: expanded.contains(node.id)) {
                        withAnimation(.snappy) {
                            if expanded.contains(node.id) { expanded.remove(node.id) }
                            else { expanded.insert(node.id) }
                        }
                    }
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Theme.cornerCard, style: .continuous).fill(Theme.card))
    }
}

struct NodeRow: View {
    let node: NodeState
    let isExpanded: Bool
    let toggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button(action: toggle) {
                HStack(alignment: .top, spacing: 10) {
                    statusIcon
                        .frame(width: 18, height: 18)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(node.title)
                            .font(.footnote.weight(.medium))
                            .multilineTextAlignment(.leading)
                        HStack(spacing: 5) {
                            Text(node.expertId)
                            if node.isVerification {
                                Text("验证")
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(Capsule().fill(Theme.running.opacity(0.12)))
                            }
                        }
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if !node.output.isEmpty {
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                }
            }
            .buttonStyle(.plain)

            if isExpanded && !node.output.isEmpty {
                VStack(alignment: .trailing, spacing: 0) {
                    ScrollView {
                        Text(node.output)
                            .font(.system(.caption2, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                    }
                    .frame(maxHeight: 220)
                    Button {
                        UIPasteboard.general.string = node.output
                        Haptics.success()
                    } label: {
                        Label("复制输出", systemImage: "doc.on.doc")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                    }
                    .buttonStyle(.plain)
                }
                .background(RoundedRectangle(cornerRadius: Theme.cornerInner).fill(Theme.cardInner))
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private var statusIcon: some View {
        switch node.status {
        case "running":
            ProgressView().controlSize(.mini)
        case "waiting_approval":
            Image(systemName: "exclamationmark.shield.fill").foregroundStyle(Theme.warning).font(.caption)
        case "completed":
            Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.success).font(.caption)
        case "failed":
            Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.danger).font(.caption)
        default:
            Image(systemName: "circle").foregroundStyle(.tertiary).font(.caption)
        }
    }
}

// MARK: - 终态横幅

struct FinishedBanner: View {
    let status: String

    var body: some View {
        Label(text, systemImage: icon)
            .font(.footnote.weight(.medium))
            .foregroundStyle(color)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(color.opacity(0.1)))
    }

    private var text: String {
        switch status {
        case "completed": return "任务已完成"
        case "failed": return "任务执行失败"
        default: return "任务已取消"
        }
    }

    private var icon: String {
        switch status {
        case "completed": return "checkmark.circle.fill"
        case "failed": return "xmark.octagon.fill"
        default: return "slash.circle"
        }
    }

    private var color: Color {
        switch status {
        case "completed": return Theme.success
        case "failed": return Theme.danger
        default: return .secondary
        }
    }
}