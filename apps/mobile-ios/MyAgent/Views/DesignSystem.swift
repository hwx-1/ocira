import SwiftUI
import UIKit

// MARK: - 设计令牌（Codex 风黑白主色 + 语义状态色，全部自适应深色模式）

enum Theme {
    static let card = Color(.secondarySystemBackground)
    static let cardInner = Color(.tertiarySystemBackground)
    static let page = Color(.systemBackground)
    static let accent = Color.primary

    static let cornerCard: CGFloat = 16
    static let cornerInner: CGFloat = 10
    static let cornerField: CGFloat = 12

    static let running = Color.blue
    static let success = Color.green
    static let danger = Color.red
    static let warning = Color.orange

    /// 任务/节点状态的唯一真源：文案 + 颜色 + 图标
    static func status(_ status: String, approvalCount: Int = 0) -> (text: String, color: Color, icon: String) {
        if approvalCount > 0 { return ("等待审批", warning, "exclamationmark.shield.fill") }
        switch status {
        case "running": return ("执行中", running, "arrow.triangle.2.circlepath")
        case "queued": return ("排队中", .secondary, "clock")
        case "waiting_approval": return ("等待审批", warning, "exclamationmark.shield.fill")
        case "completed": return ("已完成", success, "checkmark.circle.fill")
        case "failed": return ("失败", danger, "xmark.octagon.fill")
        case "cancelled": return ("已取消", .secondary, "slash.circle")
        default: return ("已中断", .secondary, "exclamationmark.circle")
        }
    }
}

// MARK: - 触觉反馈

enum Haptics {
    static func tap() { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
    static func selection() { UISelectionFeedbackGenerator().selectionChanged() }
    static func success() { UINotificationFeedbackGenerator().notificationOccurred(.success) }
    static func warning() { UINotificationFeedbackGenerator().notificationOccurred(.warning) }
    static func error() { UINotificationFeedbackGenerator().notificationOccurred(.error) }
}

// MARK: - 卡片按压反馈

struct PressableCardStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .opacity(configuration.isPressed ? 0.85 : 1)
            .animation(.snappy(duration: 0.18), value: configuration.isPressed)
    }
}

// MARK: - 状态徽标

struct StatusBadge: View {
    let text: String
    let color: Color

    var body: some View {
        Text(text)
            .font(.caption2.weight(.medium))
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule().fill(color.opacity(0.12)))
    }
}

// MARK: - 筛选 Chip

struct FilterChip: View {
    let title: String
    let count: Int?
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button {
            Haptics.selection()
            action()
        } label: {
            HStack(spacing: 4) {
                Text(title)
                if let count, count > 0 {
                    Text("\(count)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(selected ? Color(.systemBackground) : .secondary)
                }
            }
            .font(.footnote.weight(selected ? .semibold : .regular))
            .foregroundStyle(selected ? Color(.systemBackground) : .primary)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(Capsule().fill(selected ? Color.primary : Theme.card))
        }
        .buttonStyle(.plain)
    }
}

// MARK: - 空状态

struct EmptyStateView: View {
    let icon: String
    let title: String
    let subtitle: String
    var iconColor: Color = .secondary
    var actionTitle: String?
    var action: (() -> Void)?

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 34))
                .foregroundStyle(iconColor.opacity(0.7))
            Text(title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
            Text(subtitle)
                .font(.caption)
                .foregroundStyle(.tertiary)
                .multilineTextAlignment(.center)
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .font(.footnote.weight(.medium))
                    .buttonStyle(.bordered)
                    .tint(.primary)
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 56)
        .padding(.horizontal, 24)
    }
}

// MARK: - 骨架屏

struct SkeletonTaskRow: View {
    @State private var pulse = false

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            RoundedRectangle(cornerRadius: 6).fill(Theme.cardInner).frame(width: 22, height: 22)
            VStack(alignment: .leading, spacing: 8) {
                RoundedRectangle(cornerRadius: 4).fill(Theme.cardInner).frame(height: 13).frame(maxWidth: .infinity)
                RoundedRectangle(cornerRadius: 4).fill(Theme.cardInner).frame(width: 160, height: 10)
            }
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: Theme.cornerCard, style: .continuous).fill(Theme.card))
        .opacity(pulse ? 0.55 : 1)
        .onAppear {
            withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { pulse = true }
        }
    }
}

// MARK: - 分区小标题

struct SectionCaption: View {
    let text: String
    var body: some View {
        Text(text)
            .font(.caption.bold())
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Diff 按文件分组

struct FileDiff: Identifiable {
    let id = UUID()
    let name: String
    let adds: Int
    let dels: Int
    let body: String
}

enum DiffParser {
    /// 把 unified diff 拆成按文件的段落（兼容 diff --git / Index: 两种头）
    static func files(from diff: String) -> [FileDiff] {
        var result: [FileDiff] = []
        var currentName: String?
        var currentLines: [String] = []

        func flush() {
            guard let name = currentName else { return }
            let adds = currentLines.filter { $0.hasPrefix("+") && !$0.hasPrefix("+++") }.count
            let dels = currentLines.filter { $0.hasPrefix("-") && !$0.hasPrefix("---") }.count
            result.append(FileDiff(name: name, adds: adds, dels: dels, body: currentLines.joined(separator: "\n")))
        }

        for line in diff.components(separatedBy: "\n") {
            if line.hasPrefix("diff --git ") {
                flush()
                let parts = line.split(separator: " ")
                currentName = parts.last.map { String($0.dropFirst(2)) } ?? line
                currentLines = [line]
            } else if line.hasPrefix("Index: ") {
                flush()
                currentName = String(line.dropFirst(7))
                currentLines = [line]
            } else if currentName != nil {
                currentLines.append(line)
            }
        }
        flush()
        if result.isEmpty && !diff.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            result.append(FileDiff(name: "变更", adds: 0, dels: 0, body: diff))
        }
        return result
    }
}

/// 可折叠的单文件 Diff 段落
struct FileDiffSection: View {
    let file: FileDiff
    @State private var expanded = true

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.tap()
                withAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "doc.text")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(file.name)
                        .font(.caption.monospaced().weight(.medium))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer()
                    if file.adds > 0 { Text("+\(file.adds)").font(.caption2.monospaced()).foregroundStyle(Theme.success) }
                    if file.dels > 0 { Text("-\(file.dels)").font(.caption2.monospaced()).foregroundStyle(Theme.danger) }
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(Theme.card)
            }
            .buttonStyle(.plain)

            if expanded {
                DiffLinesView(diff: file.body)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: Theme.cornerInner, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Theme.cornerInner, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.06), lineWidth: 1)
        )
    }
}

// MARK: - 相对时间

enum TimeText {
    static func relative(_ ms: Double) -> String {
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.unitsStyle = .abbreviated
        return formatter.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date())
    }
}