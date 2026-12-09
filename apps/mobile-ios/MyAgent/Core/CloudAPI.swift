import Foundation

/// cloud-relay 账号 REST 客户端（/v1/auth/*）+ 云网关（/v1/ai/*）
/// 双 Token 会话：accessToken 临期（<60s）自动静默续期；refreshToken 旋转式。
@MainActor
final class CloudAPI {
    private(set) var baseURL: URL
    private(set) var session: CloudSession?

    /// 会话变更回调（登录 / 刷新 / 登出）
    var onSessionChange: ((CloudSession?) -> Void)?

    private static let sessionAccount = "cloud-session"
    private static let serverURLKey = "cloud-server-url"
    static let defaultServerURL = "http://127.0.0.1:9600"

    private var refreshTask: Task<CloudSession, Error>?
    private let urlSession: URLSession = {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 20
        return URLSession(configuration: config)
    }()

    init() {
        let saved = UserDefaults.standard.string(forKey: Self.serverURLKey) ?? Self.defaultServerURL
        self.baseURL = URL(string: saved) ?? URL(string: Self.defaultServerURL)!
        if let data = Keychain.load(account: Self.sessionAccount) {
            self.session = try? JSONDecoder().decode(CloudSession.self, from: data)
        }
    }

    // MARK: - 配置

    func updateServerURL(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: trimmed), url.scheme != nil else { return }
        baseURL = url
        UserDefaults.standard.set(trimmed, forKey: Self.serverURLKey)
    }

    // MARK: - 会话持久化

    private func persist(_ newSession: CloudSession?) {
        session = newSession
        if let s = newSession, let data = try? JSONEncoder().encode(s) {
            Keychain.save(data, account: Self.sessionAccount)
        } else {
            Keychain.delete(account: Self.sessionAccount)
        }
        onSessionChange?(newSession)
    }

    // MARK: - 认证接口

    func register(email: String, password: String, displayName: String?) async throws -> CloudRegisterResult {
        var body: [String: Any] = ["email": email, "password": password]
        if let name = displayName, !name.isEmpty { body["displayName"] = name }
        return try await request("POST", "/v1/auth/register", body: body)
    }

    func verifyEmail(email: String, code: String) async throws {
        let s: CloudSession = try await request("POST", "/v1/auth/verify-email", body: ["email": email, "code": code])
        persist(s)
    }

    func resendCode(email: String) async throws {
        let _: EmptyResult = try await request("POST", "/v1/auth/resend-code", body: ["email": email])
    }

    func login(email: String, password: String) async throws {
        let s: CloudSession = try await request(
            "POST", "/v1/auth/login",
            body: ["email": email, "password": password, "deviceName": "iPhone"]
        )
        persist(s)
    }

    func logout() async {
        if let token = session?.refreshToken {
            let _: EmptyResult? = try? await request("POST", "/v1/auth/logout", body: ["refreshToken": token])
        }
        persist(nil)
    }

    // MARK: - 云网关（OpenAI 兼容）

    /// 模型目录：GET /v1/ai/models
    func fetchModels() async throws -> [CloudModel] {
        struct Wrapper: Decodable {
            struct Item: Decodable {
                struct Pricing: Decodable {
                    let inputPer1k: Double?
                    let outputPer1k: Double?
                    enum CodingKeys: String, CodingKey {
                        case inputPer1k = "input_per_1k"
                        case outputPer1k = "output_per_1k"
                    }
                }
                let id: String
                let displayName: String?
                let pricing: Pricing?
                enum CodingKeys: String, CodingKey {
                    case id
                    case displayName = "display_name"
                    case pricing
                }
            }
            let data: [Item]?
        }
        let wrapper: Wrapper = try await authedRequest("GET", "/v1/ai/models")
        return (wrapper.data ?? []).map {
            CloudModel(
                id: $0.id,
                displayName: $0.displayName?.isEmpty == false ? $0.displayName! : $0.id,
                inputPer1k: $0.pricing?.inputPer1k ?? 0,
                outputPer1k: $0.pricing?.outputPer1k ?? 0
            )
        }
    }

    /// 流式对话：POST /v1/ai/chat/completions（SSE 透传，data: 行内含 delta.content）
    func streamChat(
        model: String,
        messages: [[String: String]],
        onDelta: @escaping @MainActor (String) -> Void
    ) async throws {
        let token = try await validAccessToken()
        var req = URLRequest(url: baseURL.appendingPathComponent("/v1/ai/chat/completions"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONSerialization.data(
            withJSONObject: ["model": model, "messages": messages, "stream": true]
        )

        let (bytes, response) = try await urlSession.bytes(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if status != 200 {
            var body = Data()
            for try await byte in bytes { body.append(byte) }
            let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
            if let err = json?["error"] as? [String: Any] {
                throw RpcError(
                    code: JSONUtil.int(err, "code") ?? -32603,
                    message: JSONUtil.string(err, "message") ?? "对话请求失败（HTTP \(status)）"
                )
            }
            if status == 401 { throw RpcError(code: CloudErrorCode.unauthorized, message: "登录凭证已失效，请重新登录") }
            throw RpcError(code: -32603, message: "对话请求失败（HTTP \(status)）")
        }

        for try await line in bytes.lines {
            guard line.hasPrefix("data:") else { continue }
            let payload = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
            if payload.isEmpty || payload == "[DONE]" { continue }
            guard let data = payload.data(using: .utf8),
                  let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
            if let err = obj["error"] as? [String: Any], let message = JSONUtil.string(err, "message") {
                throw RpcError(code: JSONUtil.int(err, "code") ?? -32603, message: message)
            }
            guard let choices = obj["choices"] as? [[String: Any]],
                  let delta = choices.first?["delta"] as? [String: Any],
                  let content = delta["content"] as? String, !content.isEmpty else { continue }
            await onDelta(content)
        }
    }

    // MARK: - Token 管理

    /// 取有效 accessToken；临期自动刷新（单飞：并发调用共享同一次刷新）
    func validAccessToken() async throws -> String {
        guard let s = session else {
            throw RpcError(code: CloudErrorCode.unauthorized, message: "未登录")
        }
        let nowMs = Date().timeIntervalSince1970 * 1000
        if s.accessExpiresAt - nowMs > 60_000 {
            return s.accessToken
        }
        return try await refreshSession().accessToken
    }

    @discardableResult
    func refreshSession(force: Bool = false) async throws -> CloudSession {
        if let inflight = refreshTask { return try await inflight.value }
        guard let current = session else {
            throw RpcError(code: CloudErrorCode.unauthorized, message: "未登录")
        }
        if !force {
            let nowMs = Date().timeIntervalSince1970 * 1000
            if current.accessExpiresAt - nowMs > 60_000 { return current }
        }
        let token = current.refreshToken
        let task = Task<CloudSession, Error> { [urlSession, baseURL] in
            let s: CloudSession = try await Self.rawRequest(
                urlSession: urlSession, baseURL: baseURL,
                method: "POST", path: "/v1/auth/refresh",
                body: ["refreshToken": token], bearer: nil
            )
            return s
        }
        refreshTask = task
        defer { refreshTask = nil }
        do {
            let fresh = try await task.value
            persist(fresh)
            return fresh
        } catch let err as RpcError where err.code == CloudErrorCode.invalidRefreshToken || err.code == CloudErrorCode.unauthorized {
            // refreshToken 已失效（旋转作废 / 全端下线）：清会话回登录页
            persist(nil)
            throw err
        }
    }

    // MARK: - HTTP 基建

    private struct EmptyResult: Codable {}

    private func request<T: Decodable>(_ method: String, _ path: String, body: [String: Any]? = nil, bearer: String? = nil) async throws -> T {
        try await Self.rawRequest(urlSession: urlSession, baseURL: baseURL, method: method, path: path, body: body, bearer: bearer)
    }

    /// 带 Bearer 的请求：401 时静默刷新后重试一次
    private func authedRequest<T: Decodable>(_ method: String, _ path: String, body: [String: Any]? = nil) async throws -> T {
        let token = try await validAccessToken()
        do {
            return try await request(method, path, body: body, bearer: token)
        } catch let err as RpcError where err.code == CloudErrorCode.unauthorized {
            let fresh = try await refreshSession(force: true)
            return try await request(method, path, body: body, bearer: fresh.accessToken)
        }
    }

    private static func rawRequest<T: Decodable>(
        urlSession: URLSession, baseURL: URL,
        method: String, path: String,
        body: [String: Any]?, bearer: String?
    ) async throws -> T {
        var req = URLRequest(url: baseURL.appendingPathComponent(path))
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let bearer { req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        if let body { req.httpBody = try JSONSerialization.data(withJSONObject: body) }

        let (data, response) = try await urlSession.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]

        if status != 200 {
            if let err = json?["error"] as? [String: Any] {
                throw RpcError(code: JSONUtil.int(err, "code") ?? -32603,
                               message: JSONUtil.string(err, "message") ?? "请求失败（HTTP \(status)）")
            }
            throw RpcError(code: -32603, message: "请求失败（HTTP \(status)）")
        }
        // 个别接口返回空对象也视为成功
        if T.self == EmptyResult.self, let empty = EmptyResult() as? T { return empty }
        guard let json else { throw RpcError(code: -32603, message: "响应不是合法 JSON") }
        return try JSONUtil.decode(T.self, from: json)
    }
}