import SwiftUI
import UIKit

/// 手机端主界面：纯对话（与 Web 工作台同账号、同额度）
struct ChatView: View {
    @Environment(AppModel.self) private var model
    @State private var input = ""
    @State private var showSettings = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                messageList
                composer
            }
            .background(Color(.systemBackground))
            .navigationTitle("Ocira")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { modelPicker }
                ToolbarItem(placement: .topBarTrailing) {
                    HStack(spacing: 6) {
                        Button {
                            Haptics.tap()
                            model.clear()
                        } label: {
                            Image(systemName: "square.and.pencil")
                        }
                        .disabled(model.messages.isEmpty)
                        .accessibilityIdentifier("chat.clear")

                        Button {
                            showSettings = true
                        } label: {
                            Image(systemName: "gearshape")
                        }
                        .accessibilityIdentifier("chat.settings")
                    }
                }
            }
            .sheet(isPresented: $showSettings) { SettingsSheet() }
        }
    }

    // MARK: - 消息列表

    private var messageList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if model.messages.isEmpty {
                        EmptyStateView(
                            icon: "bubble.left.and.bubble.right",
                            title: "开始对话",
                            subtitle: "手机端只做对话；读写本机文件、派发工程任务请使用桌面端。"
                        )
                    }
                    ForEach(model.messages) { message in
                        MessageRow(message: message)
                            .id(message.id)
                    }
                    if let errorText = model.errorText {
                        Text(errorText)
                            .font(.footnote)
                            .foregroundStyle(Theme.danger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Color.clear.frame(height: 1).id("bottom")
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: model.messages.count) { _, _ in
                withAnimation(.snappy) { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            .onChange(of: model.messages.last?.content) { _, _ in
                proxy.scrollTo("bottom", anchor: .bottom)
            }
        }
    }

    // MARK: - 模型选择

    private var modelPicker: some View {
        Menu {
            if model.models.isEmpty {
                Text(model.modelsLoading ? "正在读取模型…" : "暂无可用模型")
            } else {
                ForEach(model.models) { item in
                    Button {
                        Haptics.selection()
                        model.selectModel(item.id)
                    } label: {
                        Label(
                            "\(item.displayName) · \(item.priceText)",
                            systemImage: item.id == model.selectedModelId ? "checkmark" : "circle"
                        )
                    }
                }
            }
            Button {
                Task { await model.loadModels() }
            } label: {
                Label("刷新模型目录", systemImage: "arrow.clockwise")
            }
        } label: {
            HStack(spacing: 4) {
                Text(model.selectedModel?.displayName ?? "选择模型")
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(.primary)
        }
        .accessibilityIdentifier("chat.modelPicker")
    }

    // MARK: - 输入栏

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField("给 Ocira 发消息", text: $input, axis: .vertical)
                .lineLimit(1...5)
                .font(.subheadline)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(RoundedRectangle(cornerRadius: 20, style: .continuous).fill(Theme.card))
                .accessibilityIdentifier("chat.input")

            Button {
                if model.isStreaming {
                    Haptics.warning()
                    model.stop()
                } else {
                    Haptics.tap()
                    let text = input
                    input = ""
                    model.send(text)
                }
            } label: {
                Image(systemName: model.isStreaming ? "stop.circle.fill" : "arrow.up.circle.fill")
                    .font(.system(size: 30))
                    .foregroundStyle(canSend || model.isStreaming ? Color.primary : Color.secondary.opacity(0.4))
            }
            .disabled(!canSend && !model.isStreaming)
            .accessibilityIdentifier(model.isStreaming ? "chat.stop" : "chat.send")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.bar)
    }

    private var canSend: Bool {
        !model.isStreaming && !input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

// MARK: - 单条消息

private struct MessageRow: View {
    let message: ChatMessage

    var body: some View {
        if message.role == .user {
            Text(message.content)
                .font(.subheadline)
                .textSelection(.enabled)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(RoundedRectangle(cornerRadius: 18, style: .continuous).fill(Theme.card))
                .frame(maxWidth: .infinity, alignment: .trailing)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text("AI")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                    if let modelId = message.modelId {
                        Text(modelId)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.tertiary)
                    }
                    if message.content.isEmpty {
                        ProgressView().controlSize(.mini)
                    }
                }
                Text(markdownText)
                    .font(.subheadline)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var markdownText: AttributedString {
        (try? AttributedString(markdown: message.content)) ?? AttributedString(message.content)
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
                Section {
                    TextField("https://relay.hwxzi.top", text: $serverURL)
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
                    Button("保存并刷新") { saveServer() }
                        .font(.footnote)
                        .disabled(serverURL.trimmingCharacters(in: .whitespaces).isEmpty)
                } header: {
                    Text("服务器地址")
                } footer: {
                    Text("同一账号在 Web、桌面端与手机端通用；手机端仅对话，读写本机文件请用桌面端。")
                        .font(.caption2)
                }
                Section {
                    Button("退出登录", role: .destructive) { confirmLogout = true }
                } footer: {
                    Text("Ocira iOS · 对话走云网关 /v1/ai（OpenAI 兼容）")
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
            serverError = "地址格式不合法，需形如 https://host"
            Haptics.error()
            return
        }
        model.updateServerURL(trimmed)
        serverURL = model.api.baseURL.absoluteString
        Haptics.success()
        model.showBanner("已保存")
    }
}
