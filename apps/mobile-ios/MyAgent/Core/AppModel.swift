import Foundation
import Observation

// MARK: - 全局状态

/// 手机端 = 纯对话（与 Web 工作台同账号、同额度）；读写本机文件仅桌面端提供。
@MainActor
@Observable
final class AppModel {
    let api = CloudAPI()

    var session: CloudSession?
    var models: [CloudModel] = []
    var selectedModelId: String?
    var messages: [ChatMessage] = []
    var isStreaming = false
    var modelsLoading = false
    var errorText: String?
    var banner: String?

    private static let modelKey = "selected-model-id"
    private var streamTask: Task<Void, Never>?
    /// 当前流式请求标识：旧请求收尾时据此放弃，避免覆盖新请求的状态
    private var streamToken: UUID?
    private var bannerTask: Task<Void, Never>?

    init() {
        session = api.session
        selectedModelId = UserDefaults.standard.string(forKey: Self.modelKey)

        api.onSessionChange = { [weak self] newSession in
            guard let self else { return }
            self.session = newSession
            if newSession == nil {
                self.resetChat()
            } else {
                Task { await self.loadModels() }
            }
        }

        if session != nil {
            Task { await loadModels() }
        }
    }

    var selectedModel: CloudModel? {
        models.first { $0.id == selectedModelId }
    }

    // MARK: - 模型目录

    func loadModels() async {
        modelsLoading = true
        defer { modelsLoading = false }
        do {
            let list = try await api.fetchModels()
            models = list
            if selectedModelId == nil || !list.contains(where: { $0.id == selectedModelId }) {
                selectedModelId = list.first?.id
            }
            if let selectedModelId {
                UserDefaults.standard.set(selectedModelId, forKey: Self.modelKey)
            }
            errorText = nil
        } catch {
            errorText = error.localizedDescription
        }
    }

    func selectModel(_ id: String) {
        selectedModelId = id
        UserDefaults.standard.set(id, forKey: Self.modelKey)
    }

    // MARK: - 对话

    func send(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !isStreaming else { return }
        guard let modelId = selectedModelId else {
            errorText = models.isEmpty ? "云网关暂未提供可用模型，请稍后再试" : "请先选择一个模型"
            return
        }

        messages.append(ChatMessage(role: .user, content: trimmed))
        let reply = ChatMessage(role: .assistant, content: "", modelId: modelId)
        messages.append(reply)
        let replyId = reply.id
        let history = messages.dropLast().map { ["role": $0.role.rawValue, "content": $0.content] }

        isStreaming = true
        errorText = nil
        let token = UUID()
        streamToken = token
        streamTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await api.streamChat(model: modelId, messages: history) { [weak self] delta in
                    guard let self, self.streamToken == token else { return }
                    self.appendDelta(delta, to: replyId)
                }
            } catch is CancellationError {
                /* 用户主动停止：保留已生成内容 */
            } catch let err as URLError where err.code == .cancelled {
                /* 同上 */
            } catch {
                if self.streamToken == token { self.errorText = error.localizedDescription }
            }
            guard self.streamToken == token else { return }
            self.isStreaming = false
            self.streamTask = nil
            self.dropEmptyReply(replyId)
        }
    }

    func stop() {
        streamTask?.cancel()
    }

    func clear() {
        cancelStream()
        messages = []
        errorText = nil
    }

    private func appendDelta(_ delta: String, to id: UUID) {
        guard let index = messages.firstIndex(where: { $0.id == id }) else { return }
        messages[index].content += delta
    }

    private func dropEmptyReply(_ id: UUID) {
        guard let index = messages.firstIndex(where: { $0.id == id }),
              messages[index].content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        messages.remove(at: index)
    }

    private func resetChat() {
        cancelStream()
        messages = []
        models = []
        errorText = nil
    }

    /// 立即放弃当前流（清空 / 登出场景）：旧请求收尾时不再改写状态
    private func cancelStream() {
        streamToken = nil
        streamTask?.cancel()
        streamTask = nil
        isStreaming = false
    }

    // MARK: - 其它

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
        Task { await loadModels() }
    }

    func updateServerURL(_ url: String) {
        api.updateServerURL(url)
        if session != nil {
            Task { await loadModels() }
        }
    }

    func logout() {
        Task { await api.logout() }
    }
}
